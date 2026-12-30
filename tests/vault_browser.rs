// Vault in the browser: field detection, safe location, formatting, execution without leaking
// secrets, multiple saved logins, approval re-checks, and a locked or locked-out vault.
use std::collections::VecDeque;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicUsize, Ordering};

use futures_util::future::BoxFuture;
use kou::tools::vault::VaultTool;
use kou::vault::crypto::ScryptParams;
use kou::vault::{
    BrowserFiller, DetectedField, FieldClassifier, FieldFacts, FieldFiller, FieldTarget, FieldType,
    FillApprovalShown, FillApprover, FillKind, FillStatus, FrameSnapshot, NewCredential,
    PageSnapshot, RawField, SelectOption, StoredValue, VaultError, VaultFillError,
    VaultFillOutcome, VaultFillPlan, add_credential, build_field_verdict_prompt, classify_field,
    classify_fields, create_pin_with_params, detect_fields, execute_fill, extract_base_domain,
    fill_credential, format_value, locate_fields, lock_vault, logins_for_site,
    parse_field_verdicts, prepare_fill, unlock_vault_at_with_params, unlock_vault_with_params,
    vault_file,
};
use tempfile::tempdir;

const PIN: &str = "123456";
const TEST_SCRYPT: ScryptParams = ScryptParams {
    n: 1_024,
    r: 8,
    p: 1,
};
static SERIAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

struct EnvGuard {
    previous: Option<String>,
}

impl EnvGuard {
    fn capture() -> Self {
        Self {
            previous: std::env::var("KOU_VAULT_KEY").ok(),
        }
    }

    fn set(&self, value: Option<&str>) {
        // SAFETY: tests in this file hold SERIAL, so only one thread touches the variable.
        unsafe {
            match value {
                Some(value) => std::env::set_var("KOU_VAULT_KEY", value),
                None => std::env::remove_var("KOU_VAULT_KEY"),
            }
        }
    }
}

impl Drop for EnvGuard {
    fn drop(&mut self) {
        // SAFETY: same serialized access as set().
        unsafe {
            match &self.previous {
                Some(value) => std::env::set_var("KOU_VAULT_KEY", value),
                None => std::env::remove_var("KOU_VAULT_KEY"),
            }
        }
    }
}

fn field(name: &str, input_type: &str) -> RawField {
    RawField {
        selector: format!("#{name}"),
        name: name.to_owned(),
        input_type: input_type.to_owned(),
        ..RawField::default()
    }
}

fn with_autocomplete(mut field: RawField, autocomplete: &str) -> RawField {
    field.autocomplete = autocomplete.to_owned();
    field
}

fn option(value: &str, label: &str) -> SelectOption {
    SelectOption {
        value: value.to_owned(),
        label: label.to_owned(),
    }
}

fn select(name: &str, options: Vec<SelectOption>) -> RawField {
    RawField {
        selector: format!("#{name}"),
        tag: "select".to_owned(),
        input_type: String::new(),
        name: name.to_owned(),
        options,
        ..RawField::default()
    }
}

fn page(url: &str, fields: Vec<RawField>) -> PageSnapshot {
    PageSnapshot::single(url, fields)
}

fn login_page() -> PageSnapshot {
    page(
        "http://localhost:3000/native",
        vec![field("email", "email"), field("password", "password")],
    )
}

fn card_page() -> PageSnapshot {
    page(
        "http://localhost:3000/pay",
        vec![
            field("cardnumber", "text"),
            select("expmonth", vec![option("5", "May"), option("6", "June")]),
            select(
                "expyear",
                vec![
                    option("2026", "2026"),
                    option("2027", "2027"),
                    option("2028", "2028"),
                ],
            ),
            field("cvv", "text"),
        ],
    )
}

fn create_vault() -> tempfile::TempDir {
    let dir = tempdir().unwrap();
    create_pin_with_params(dir.path(), PIN, &TEST_SCRYPT).unwrap();
    dir
}

fn add_login(dir: &Path, title: &str, identifier: &str, password: &str, domain: &str) -> String {
    add_credential(
        dir,
        NewCredential::Login {
            title: title.to_owned(),
            identifier: identifier.to_owned(),
            domain: domain.to_owned(),
            password: password.to_owned(),
        },
    )
    .unwrap()
    .id
}

fn add_card(dir: &Path, number: &str, cvv: &str, month: &str, year: &str) -> String {
    add_credential(
        dir,
        NewCredential::Card {
            title: "Card".to_owned(),
            number: number.to_owned(),
            cvv: cvv.to_owned(),
            month: month.to_owned(),
            year: year.to_owned(),
        },
    )
    .unwrap()
    .id
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Write {
    frame: usize,
    selector: String,
    field_type: FieldType,
    value: String,
}

struct FakeBrowser {
    pages: Mutex<VecDeque<PageSnapshot>>,
    writes: Mutex<Vec<Write>>,
    logged: Mutex<Vec<(usize, String, FieldType)>>,
    refused: Mutex<Vec<FieldType>>,
    protect_calls: AtomicUsize,
}

impl FakeBrowser {
    fn new(snapshot: PageSnapshot) -> Self {
        Self::with_pages(vec![snapshot])
    }

    fn with_pages(pages: Vec<PageSnapshot>) -> Self {
        FakeBrowser {
            pages: Mutex::new(pages.into()),
            writes: Mutex::new(Vec::new()),
            logged: Mutex::new(Vec::new()),
            refused: Mutex::new(Vec::new()),
            protect_calls: AtomicUsize::new(0),
        }
    }

    fn refuse(&self, field_type: FieldType) {
        self.refused.lock().unwrap().push(field_type);
    }

    fn writes(&self) -> Vec<Write> {
        self.writes.lock().unwrap().clone()
    }

    fn logged(&self) -> Vec<(usize, String, FieldType)> {
        self.logged.lock().unwrap().clone()
    }
}

impl FieldFiller for FakeBrowser {
    fn protect<'a>(&'a self, plan: &'a VaultFillPlan) -> BoxFuture<'a, ()> {
        Box::pin(async move {
            let _ = plan;
            self.protect_calls.fetch_add(1, Ordering::SeqCst);
        })
    }

    fn fill_field<'a>(&'a self, target: &'a FieldTarget, value: &'a str) -> BoxFuture<'a, bool> {
        Box::pin(async move {
            self.logged.lock().unwrap().push((
                target.frame,
                target.field.selector.clone(),
                target.field.field_type,
            ));
            self.writes.lock().unwrap().push(Write {
                frame: target.frame,
                selector: target.field.selector.clone(),
                field_type: target.field.field_type,
                value: value.to_owned(),
            });
            !self
                .refused
                .lock()
                .unwrap()
                .contains(&target.field.field_type)
        })
    }
}

impl BrowserFiller for FakeBrowser {
    fn snapshot<'a>(&'a self) -> BoxFuture<'a, Result<PageSnapshot, String>> {
        Box::pin(async move {
            let mut pages = self.pages.lock().unwrap();
            if pages.len() > 1 {
                Ok(pages.pop_front().unwrap())
            } else {
                Ok(pages.front().cloned().unwrap_or_default())
            }
        })
    }
}

struct FakeClassifier {
    answer: Mutex<Option<Result<Vec<Option<FieldType>>, String>>>,
    seen: Mutex<Vec<String>>,
}

impl FakeClassifier {
    fn answering(answer: Result<Vec<Option<FieldType>>, String>) -> Self {
        FakeClassifier {
            answer: Mutex::new(Some(answer)),
            seen: Mutex::new(Vec::new()),
        }
    }
}

impl FieldClassifier for FakeClassifier {
    fn classify<'a>(
        &'a self,
        facts: &'a [FieldFacts],
        _kind: Option<FillKind>,
    ) -> BoxFuture<'a, Result<Option<Vec<Option<FieldType>>>, String>> {
        Box::pin(async move {
            self.seen
                .lock()
                .unwrap()
                .push(serde_json::to_string(facts).unwrap());
            self.answer.lock().unwrap().clone().transpose()
        })
    }
}

struct FakeApprover {
    approved: bool,
    seen: Mutex<Vec<FillApprovalShown>>,
}

impl FakeApprover {
    fn new(approved: bool) -> Self {
        FakeApprover {
            approved,
            seen: Mutex::new(Vec::new()),
        }
    }
}

impl FillApprover for FakeApprover {
    fn approve<'a>(
        &'a self,
        shown: &'a FillApprovalShown,
    ) -> BoxFuture<'a, Result<bool, VaultError>> {
        Box::pin(async move {
            self.seen.lock().unwrap().push(shown.clone());
            Ok(self.approved)
        })
    }
}

#[tokio::test]
async fn detection_classifies_login_checkout_and_change_password_fields() {
    let _serial = SERIAL.lock().await;
    assert_eq!(
        classify_field(&field("email", "email")),
        Some(FieldType::Identifier)
    );
    assert_eq!(
        classify_field(&with_autocomplete(field("box", "text"), "username")),
        Some(FieldType::Identifier)
    );
    assert_eq!(
        classify_field(&field("login", "text")),
        Some(FieldType::Identifier)
    );
    assert_eq!(
        classify_field(&field("contraseña", "text")),
        Some(FieldType::Password)
    );
    assert_eq!(
        classify_field(&with_autocomplete(field("a", "text"), "current-password")),
        Some(FieldType::Password)
    );
    assert_eq!(
        classify_field(&with_autocomplete(field("a", "text"), "new-password")),
        Some(FieldType::Password)
    );
    assert_eq!(
        classify_field(&field("cardnumber", "text")),
        Some(FieldType::CardNumber)
    );
    assert_eq!(
        classify_field(&with_autocomplete(field("a", "text"), "cc-csc")),
        Some(FieldType::CardCvv)
    );
    assert_eq!(
        classify_field(&with_autocomplete(field("a", "text"), "cc-exp")),
        Some(FieldType::CardExpiry)
    );
    assert_eq!(
        classify_field(&field("pan", "text")),
        Some(FieldType::CardNumber)
    );
    // Placeholder-only fields are not guessed: a missed field costs a manual fill.
    let placeholder_only = RawField {
        placeholder: "Email".to_owned(),
        ..field("q", "text")
    };
    assert_eq!(classify_field(&placeholder_only), None);

    // An expiry select beside a card number is expiry even without a telling name.
    let birthday_card = vec![
        field("cardnumber", "text"),
        select(
            "choice",
            vec![
                option("1", "Jan"),
                option("2", "Feb"),
                option("3", "Mar"),
                option("4", "Apr"),
                option("5", "May"),
                option("6", "Jun"),
            ],
        ),
    ];
    let types = classify_fields(&birthday_card, None);
    assert_eq!(
        types,
        vec![Some(FieldType::CardNumber), Some(FieldType::CardExpiry)]
    );

    // The classifier refines verdicts but sees declarations only, never a value.
    let fields = vec![
        field("user", "text"),
        field("pw", "password"),
        field("card_code", "text"),
    ];
    let classifier = FakeClassifier::answering(Ok(vec![
        Some(FieldType::Identifier),
        Some(FieldType::Password),
        Some(FieldType::CardCvv),
    ]));
    let detected = detect_fields(&fields, Some(&classifier), Some(FillKind::Login)).await;
    assert_eq!(
        detected.types,
        vec![
            Some(FieldType::Identifier),
            Some(FieldType::Password),
            Some(FieldType::CardCvv)
        ]
    );
    let seen: serde_json::Value =
        serde_json::from_str(&classifier.seen.lock().unwrap()[0]).unwrap();
    assert!(seen[0].get("value").is_none() && seen[0].get("index") == Some(&serde_json::json!(0)));

    let down = FakeClassifier::answering(Err("provider down".to_owned()));
    let fallback = detect_fields(&fields, Some(&down), None).await;
    assert_eq!(
        fallback.types,
        vec![Some(FieldType::Identifier), Some(FieldType::Password), None]
    );
    let wrong = FakeClassifier::answering(Ok(vec![Some(FieldType::Password)]));
    let fallback = detect_fields(&fields, Some(&wrong), None).await;
    assert_eq!(
        fallback.types,
        vec![Some(FieldType::Identifier), Some(FieldType::Password), None]
    );

    assert_eq!(
        parse_field_verdicts(r#"Here it is: ["username", "pass", "cvc"] done"#, 3),
        Some(vec![
            Some(FieldType::Identifier),
            Some(FieldType::Password),
            Some(FieldType::CardCvv)
        ])
    );
    assert_eq!(
        parse_field_verdicts(r#"["identifier","none","card-cvv"]"#, 3),
        Some(vec![
            Some(FieldType::Identifier),
            None,
            Some(FieldType::CardCvv)
        ])
    );
    assert_eq!(parse_field_verdicts(r#"["password"]"#, 3), None);
    assert_eq!(
        parse_field_verdicts(r#"["password","password","otp"]"#, 3),
        None
    );
    let prompt =
        build_field_verdict_prompt(&kou::vault::field_facts(&fields), Some(FillKind::Card));
    assert!(prompt.contains("payment card") && prompt.ends_with("JSON array."));
}

#[tokio::test]
async fn location_picks_login_and_card_fields_and_rejects_unsafe_pages() {
    let _serial = SERIAL.lock().await;
    let signup = page(
        "http://localhost:3000/signup",
        vec![
            RawField {
                form: 0,
                ..field("email", "email")
            },
            RawField {
                form: 0,
                ..field("password", "password")
            },
            RawField {
                form: 1,
                ..field("user-email", "email")
            },
            RawField {
                form: 1,
                ..with_autocomplete(field("new", "password"), "new-password")
            },
        ],
    );
    let located = locate_fields(&signup, FillKind::Login, "localhost", None)
        .await
        .unwrap();
    assert_eq!(
        located
            .targets
            .iter()
            .map(|target| target.field.selector.as_str())
            .collect::<Vec<_>>(),
        vec!["#email", "#password"]
    );
    assert_eq!(located.receiver, None);

    let change = page(
        "http://localhost:3000/change",
        vec![
            with_autocomplete(field("current", "password"), "current-password"),
            with_autocomplete(field("next", "password"), "new-password"),
            field("confirm_password", "password"),
        ],
    );
    let located = locate_fields(&change, FillKind::Login, "localhost", None)
        .await
        .unwrap();
    assert_eq!(
        located
            .targets
            .iter()
            .map(|target| target.field.selector.as_str())
            .collect::<Vec<_>>(),
        vec!["#current"],
        "the current password box wins over the new-password sign-up pair"
    );

    let split = page(
        "http://localhost:3000/pay-split",
        vec![
            with_autocomplete(field("card", "text"), "cc-number"),
            RawField {
                max_length: 2,
                ..field("exp-month", "text")
            },
            RawField {
                max_length: 2,
                ..field("exp-year", "text")
            },
            field("cvc", "text"),
        ],
    );
    let located = locate_fields(&split, FillKind::Card, "localhost", None)
        .await
        .unwrap();
    assert_eq!(located.targets.len(), 4);
    assert_eq!(located.targets[1].field.field_type, FieldType::CardExpiry);
    assert_eq!(
        located.targets[1].field.part,
        Some(kou::vault::ExpiryPart::Month)
    );
    assert_eq!(
        located.targets[2].field.part,
        Some(kou::vault::ExpiryPart::Year)
    );

    // A frame of the same site is searched; the about: frame belongs to its parent.
    let same_site_frame = PageSnapshot {
        frames: vec![
            FrameSnapshot::page("http://localhost:3000/shop", Vec::new()),
            FrameSnapshot {
                parent: Some(0),
                ..FrameSnapshot::page("about:blank", Vec::new())
            },
            FrameSnapshot::page(
                "http://localhost:3000/native",
                vec![field("email", "email"), field("password", "password")],
            ),
        ],
    };
    let located = locate_fields(&same_site_frame, FillKind::Login, "localhost", None)
        .await
        .unwrap();
    assert_eq!(located.targets.len(), 2);
    assert!(located.targets.iter().all(|target| target.frame == 2));

    let hidden = page(
        "http://localhost:3000/native",
        vec![
            RawField {
                shown: false,
                ..field("email", "email")
            },
            RawField {
                shown: false,
                ..field("password", "password")
            },
        ],
    );
    assert!(
        locate_fields(&hidden, FillKind::Login, "localhost", None)
            .await
            .unwrap_err()
            .contains("invisible")
    );

    let foreign_form = page(
        "http://localhost:3000/native",
        vec![
            RawField {
                sends: vec!["http://127.0.0.1:3000/got".to_owned()],
                ..field("email", "email")
            },
            RawField {
                sends: vec!["http://127.0.0.1:3000/got".to_owned()],
                ..field("password", "password")
            },
        ],
    );
    assert!(
        locate_fields(&foreign_form, FillKind::Login, "localhost", None)
            .await
            .unwrap_err()
            .contains("sends its data to 127.0.0.1, not to localhost")
    );

    let foreign_frame = PageSnapshot {
        frames: vec![
            FrameSnapshot::page("http://localhost:3000/shop", Vec::new()),
            FrameSnapshot::page(
                "http://127.0.0.1:3000/native",
                vec![field("email", "email"), field("password", "password")],
            ),
        ],
    };
    let error = locate_fields(&foreign_frame, FillKind::Login, "localhost", None)
        .await
        .unwrap_err();
    assert!(error.contains("inside a frame of 127.0.0.1") && error.contains("handoff"));

    let card_frames = PageSnapshot {
        frames: vec![
            FrameSnapshot::page("http://localhost:3000/shop", Vec::new()),
            FrameSnapshot::page(
                "http://127.0.0.1:3000/card-number",
                vec![field("cardnumber", "text")],
            ),
            FrameSnapshot::page(
                "http://127.0.0.1:3000/card-rest",
                vec![
                    RawField {
                        placeholder: "MM / YY".to_owned(),
                        ..field("exp-date", "text")
                    },
                    field("cvc", "text"),
                ],
            ),
        ],
    };
    let located = locate_fields(&card_frames, FillKind::Card, "localhost", None)
        .await
        .unwrap();
    assert_eq!(located.receiver.as_deref(), Some("127.0.0.1"));
    assert_eq!(
        located
            .targets
            .iter()
            .map(|target| target.frame)
            .collect::<Vec<_>>(),
        vec![1, 2, 2]
    );

    let two_providers = PageSnapshot {
        frames: vec![
            FrameSnapshot::page("http://localhost:3000/shop", Vec::new()),
            FrameSnapshot::page(
                "http://127.0.0.1:3000/card-number",
                vec![field("cardnumber", "text")],
            ),
            FrameSnapshot::page(
                "http://pay.localhost:3000/card-rest",
                vec![field("exp-date", "text"), field("cvc", "text")],
            ),
        ],
    };
    let error = locate_fields(&two_providers, FillKind::Card, "localhost", None)
        .await
        .unwrap_err();
    assert!(error.contains("belong to several sites") && error.contains("handoff"));

    let open_card = page(
        "http://localhost:3000/shop",
        vec![
            RawField {
                sends: vec!["http://pay.example.com/charge".to_owned()],
                ..field("cardnumber", "text")
            },
            RawField {
                sends: vec!["http://pay.example.com/charge".to_owned()],
                ..field("cvc", "text")
            },
        ],
    );
    let error = locate_fields(&open_card, FillKind::Card, "localhost", None)
        .await
        .unwrap_err();
    assert!(error.contains("travel to example.com without encryption"));
}

#[tokio::test]
async fn fill_formats_values_wipes_memory_and_keeps_secrets_out_of_results() {
    let _serial = SERIAL.lock().await;
    let env = EnvGuard::capture();
    env.set(None);
    let dir = create_vault();
    let root = dir.path();
    let email = "synthetic.user@example.com";
    let password = "Synth3tic&pass \"x\"";
    let card_number = "4111111111111111";
    let cvv = "987";
    let first = add_login(root, "Shop", email, password, "localhost");
    let second = add_login(root, "Shop two", email, "other-pass", "localhost");
    let elsewhere = add_login(root, "Elsewhere", email, password, "shop.test");
    let card = add_card(root, card_number, cvv, "6", "2027");

    let raw_vault = fs::read_to_string(vault_file(root)).unwrap();
    assert!(
        !raw_vault.contains(email)
            && !raw_vault.contains(password)
            && !raw_vault.contains(card_number)
    );

    let site_logins = logins_for_site(root, "localhost").unwrap();
    assert_eq!(
        site_logins,
        [first.clone(), second.clone()].into_iter().collect()
    );
    assert!(!site_logins.contains(&elsewhere));

    // Card formatting: selects match month/year options, text uses MM / YY, split uses parts.
    let select_plan = prepare_fill(root, &card, "localhost", &card_page(), None)
        .await
        .unwrap();
    let values = |plan: &VaultFillPlan| -> Vec<String> {
        plan.targets()
            .iter()
            .map(|target| target.value().to_owned())
            .collect()
    };
    let select_values = values(&select_plan);
    assert_eq!(select_values, vec![card_number, "6", "2027", cvv]);
    let debug_plan = format!("{select_plan:?}");
    assert!(
        !debug_plan.contains(card_number)
            && !debug_plan.contains(cvv)
            && debug_plan.contains("redacted")
    );
    let mut cleared = prepare_fill(root, &card, "localhost", &card_page(), None)
        .await
        .unwrap();
    cleared.clear();
    assert!(
        cleared
            .targets()
            .iter()
            .all(|target| target.value().is_empty())
    );

    let text_page = page(
        "http://localhost:3000/pay",
        vec![
            field("cardnumber", "text"),
            RawField {
                placeholder: "MM / YY".to_owned(),
                ..field("exp-date", "text")
            },
            field("cvc", "text"),
        ],
    );
    let plan = prepare_fill(root, &card, "localhost", &text_page, None)
        .await
        .unwrap();
    assert_eq!(values(&plan), vec![card_number, "06 / 27", cvv]);
    let long_page = page(
        "http://localhost:3000/pay",
        vec![
            field("cardnumber", "text"),
            RawField {
                placeholder: "MM/YYYY".to_owned(),
                ..field("exp-date", "text")
            },
            field("cvc", "text"),
        ],
    );
    let plan = prepare_fill(root, &card, "localhost", &long_page, None)
        .await
        .unwrap();
    assert_eq!(values(&plan)[1], "06/2027");
    let split_page = page(
        "http://localhost:3000/pay-split",
        vec![
            field("cardnumber", "text"),
            RawField {
                max_length: 2,
                ..field("exp-month", "text")
            },
            RawField {
                max_length: 2,
                ..field("exp-year", "text")
            },
            field("cvc", "text"),
        ],
    );
    let plan = prepare_fill(root, &card, "localhost", &split_page, None)
        .await
        .unwrap();
    assert_eq!(values(&plan), vec![card_number, "06", "27", cvv]);

    let direct = DetectedField {
        selector: "#exp".to_owned(),
        field_type: FieldType::CardExpiry,
        input_type: "input".to_owned(),
        options: None,
        placeholder: Some("MM/YY".to_owned()),
        pattern: None,
        part: None,
        max_length: None,
    };
    assert_eq!(
        format_value(
            StoredValue {
                month: 6,
                year: 2027
            },
            &direct
        ),
        "06/27"
    );

    // Login execution: one credential of several is chosen by id, values never enter outcomes.
    let login_browser = FakeBrowser::new(login_page());
    let outcome = fill_credential(root, &second, "localhost", &login_browser, None, None)
        .await
        .unwrap();
    assert_eq!(outcome.status(), Some(FillStatus::Filled));
    assert_eq!(
        outcome.filled(),
        &[FieldType::Identifier, FieldType::Password]
    );
    assert!(outcome.missing().is_empty());
    assert_eq!(
        login_browser.writes(),
        vec![
            Write {
                frame: 0,
                selector: "#email".to_owned(),
                field_type: FieldType::Identifier,
                value: email.to_owned(),
            },
            Write {
                frame: 0,
                selector: "#password".to_owned(),
                field_type: FieldType::Password,
                value: "other-pass".to_owned(),
            },
        ]
    );
    assert_eq!(login_browser.protect_calls.load(Ordering::SeqCst), 1);
    let outcome_json = serde_json::to_string(&outcome).unwrap();
    assert!(
        !outcome_json.contains(email)
            && !outcome_json.contains("other-pass")
            && !format!("{outcome:?}").contains("other-pass")
    );
    let logged = format!("{:?}", login_browser.logged());
    assert!(
        logged.contains("#email")
            && logged.contains("#password")
            && !logged.contains(email)
            && !logged.contains("other-pass")
    );

    // Card execution through the fake filler keeps the formatted values and hides the secrets.
    let card_browser = FakeBrowser::new(card_page());
    let outcome = fill_credential(root, &card, "localhost", &card_browser, None, None)
        .await
        .unwrap();
    assert_eq!(outcome.status(), Some(FillStatus::Filled));
    assert_eq!(
        outcome.filled(),
        &[
            FieldType::CardNumber,
            FieldType::CardExpiry,
            FieldType::CardCvv
        ]
    );
    let writes = card_browser.writes();
    assert_eq!(
        writes
            .iter()
            .map(|write| write.value.as_str())
            .collect::<Vec<_>>(),
        vec![card_number, "6", "2027", cvv]
    );
    let outcome_json = serde_json::to_string(&outcome).unwrap();
    assert!(
        !outcome_json.contains(card_number)
            && !outcome_json.contains(cvv)
            && !outcome_json.contains("2027")
    );

    // A refused field makes the result partial; all refused is a handoff error.
    let partial_browser = FakeBrowser::new(text_page.clone());
    partial_browser.refuse(FieldType::CardCvv);
    let outcome = fill_credential(root, &card, "localhost", &partial_browser, None, None)
        .await
        .unwrap();
    assert_eq!(outcome.status(), Some(FillStatus::Partial));
    assert_eq!(
        outcome.filled(),
        &[FieldType::CardNumber, FieldType::CardExpiry]
    );
    assert_eq!(outcome.missing(), &[FieldType::CardCvv]);
    assert!(
        serde_json::to_string(&outcome)
            .unwrap()
            .contains("The page did not accept card-cvv")
    );

    let refused_browser = FakeBrowser::new(login_page());
    refused_browser.refuse(FieldType::Identifier);
    refused_browser.refuse(FieldType::Password);
    let outcome = fill_credential(root, &first, "localhost", &refused_browser, None, None)
        .await
        .unwrap();
    assert_eq!(
        outcome.error_message(),
        Some("the page did not accept the values; use browser handoff")
    );
    assert_eq!(
        outcome.missing(),
        &[FieldType::Identifier, FieldType::Password]
    );

    // Another domain's login is refused without naming the domain it was saved for.
    let refused_site = fill_credential(
        root,
        &elsewhere,
        "localhost",
        &FakeBrowser::new(login_page()),
        None,
        None,
    )
    .await
    .unwrap();
    let message = refused_site.error_message().unwrap();
    assert!(message.contains("not authorized for localhost"));
    assert!(!message.contains("shop.test"));
}

#[tokio::test]
async fn approval_sees_only_identity_and_rechecks_page_and_receiver() {
    let _serial = SERIAL.lock().await;
    let env = EnvGuard::capture();
    env.set(None);
    let dir = create_vault();
    let root = dir.path();
    let login = add_login(root, "Shop", "me@example.com", "secret-pass", "localhost");
    let card = add_card(root, "4111111111111111", "987", "6", "2027");

    let approver = FakeApprover::new(true);
    let browser = FakeBrowser::new(login_page());
    let outcome = fill_credential(root, &login, "localhost", &browser, None, Some(&approver))
        .await
        .unwrap();
    assert_eq!(outcome.status(), Some(FillStatus::Filled));
    assert_eq!(
        approver.seen.lock().unwrap().as_slice(),
        &[FillApprovalShown {
            title: "Shop".to_owned(),
            site: "localhost".to_owned(),
            receiver: None,
        }]
    );
    assert_eq!(browser.writes().len(), 2);

    let denied = FakeApprover::new(false);
    let browser = FakeBrowser::new(login_page());
    let outcome = fill_credential(root, &login, "localhost", &browser, None, Some(&denied))
        .await
        .unwrap();
    assert_eq!(outcome.error_message(), Some("fill was not approved"));
    assert!(browser.writes().is_empty());

    let moved_browser = FakeBrowser::with_pages(vec![
        login_page(),
        page(
            "http://127.0.0.1:3000/native",
            vec![field("email", "email"), field("password", "password")],
        ),
    ]);
    let outcome = fill_credential(
        root,
        &login,
        "localhost",
        &moved_browser,
        None,
        Some(&FakeApprover::new(true)),
    )
    .await
    .unwrap();
    assert!(
        outcome
            .error_message()
            .unwrap()
            .contains("left localhost while the person was approving")
    );
    assert!(moved_browser.writes().is_empty());

    let provider_card = PageSnapshot {
        frames: vec![
            FrameSnapshot::page("http://localhost:3000/shop", Vec::new()),
            FrameSnapshot::page(
                "http://127.0.0.1:3000/card-number",
                vec![field("cardnumber", "text")],
            ),
            FrameSnapshot::page(
                "http://127.0.0.1:3000/card-rest",
                vec![field("exp-date", "text"), field("cvc", "text")],
            ),
        ],
    };
    let approver = FakeApprover::new(true);
    let browser = FakeBrowser::with_pages(vec![provider_card.clone(), provider_card.clone()]);
    let outcome = fill_credential(root, &card, "localhost", &browser, None, Some(&approver))
        .await
        .unwrap();
    assert_eq!(outcome.status(), Some(FillStatus::Filled));
    assert_eq!(
        approver.seen.lock().unwrap()[0].receiver.as_deref(),
        Some("127.0.0.1")
    );

    let other_provider = PageSnapshot {
        frames: vec![
            FrameSnapshot::page("http://localhost:3000/shop", Vec::new()),
            FrameSnapshot::page(
                "http://pay.localhost:3000/card-number",
                vec![field("cardnumber", "text")],
            ),
            FrameSnapshot::page(
                "http://pay.localhost:3000/card-rest",
                vec![field("exp-date", "text"), field("cvc", "text")],
            ),
        ],
    };
    let browser = FakeBrowser::with_pages(vec![provider_card, other_provider]);
    let outcome = fill_credential(
        root,
        &card,
        "localhost",
        &browser,
        None,
        Some(&FakeApprover::new(true)),
    )
    .await
    .unwrap();
    assert_eq!(
        outcome.error_message(),
        Some(
            "the card would now go to pay.localhost, not to 127.0.0.1 as approved; call fill again"
        )
    );
    assert!(browser.writes().is_empty());
}

#[tokio::test]
async fn locked_and_locked_out_vaults_block_fill_until_the_pin_unlocks_it() {
    let _serial = SERIAL.lock().await;
    let env = EnvGuard::capture();
    env.set(None);
    let dir = create_vault();
    let root = dir.path();
    let login = add_login(root, "Shop", "me@example.com", "secret-pass", "localhost");
    lock_vault(root);

    let browser = FakeBrowser::new(login_page());
    let error = fill_credential(root, &login, "localhost", &browser, None, None)
        .await
        .unwrap_err();
    assert!(matches!(
        error,
        VaultFillError::Vault(VaultError::VaultLocked)
    ));
    assert!(browser.writes().is_empty());

    let now = 1_800_000_000_000u64;
    for _ in 0..5 {
        let _ = unlock_vault_at_with_params(root, "000000", now, &TEST_SCRYPT);
    }
    let locked_out = unlock_vault_at_with_params(root, "000000", now, &TEST_SCRYPT).unwrap_err();
    assert_eq!(
        (locked_out.status(), locked_out.code()),
        (429, "locked_out")
    );
    let error = fill_credential(root, &login, "localhost", &browser, None, None)
        .await
        .unwrap_err();
    assert!(matches!(
        error,
        VaultFillError::Vault(VaultError::VaultLocked)
    ));
    assert!(browser.writes().is_empty());

    let unlocked = unlock_vault_at_with_params(root, PIN, now + 5_000, &TEST_SCRYPT).unwrap();
    assert!(unlocked.unlocked);
    let outcome = fill_credential(root, &login, "localhost", &browser, None, None)
        .await
        .unwrap();
    assert_eq!(outcome.status(), Some(FillStatus::Filled));
    assert_eq!(browser.writes().len(), 2);

    // The store itself still needs the PIN after locking again.
    lock_vault(root);
    assert_eq!(
        unlock_vault_with_params(root, "000000", &TEST_SCRYPT)
            .unwrap_err()
            .code(),
        "wrong_pin"
    );
}

async fn wired_action_fill(
    data_dir: &Path,
    credential_id: &str,
    site: &str,
    browser: &dyn BrowserFiller,
    classify: Option<&dyn FieldClassifier>,
    approver: Option<&dyn FillApprover>,
) -> Result<VaultFillOutcome, VaultFillError> {
    fill_credential(data_dir, credential_id, site, browser, classify, approver).await
}

#[test]
fn fill_api_fits_the_current_vault_tool_entry_point() {
    // Compile-time check: the tool's public constructor and the vault fill API coexist unchanged.
    let _tool: VaultTool = VaultTool::new(PathBuf::from("data"));
    let _ = wired_action_fill;
    let _ = execute_fill::<FakeBrowser>;
    assert_eq!(
        extract_base_domain("https://shop.example.com/login"),
        "example.com"
    );
}
