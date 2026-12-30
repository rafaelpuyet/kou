use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex};

use kou::view::{
    APPROVAL_DESIGNER, APPROVAL_KIT_CSS, ApprovalBrief, AskDesigner, DESIGN_ICONS, Designer,
    WIDGET_DESIGNER, WIDGET_EXAMPLES, WIDGET_PROMPT, approval_design, create_designer,
    design_approval_card, design_icon, design_icon_names, widget_code,
};
use kou_protocol::ApprovalCard;
use serde_json::json;
#[derive(Debug, Clone)]
struct Call {
    system: String,
    content: String,
    tried: Vec<String>,
}

#[derive(Default)]
struct FakeDesigner {
    answers: Vec<(String, String)>,
    calls: Mutex<Vec<Call>>,
}

impl FakeDesigner {
    fn new(answers: &[(&str, &str)]) -> Self {
        let answers = answers
            .iter()
            .map(|(model, answer)| ((*model).to_owned(), (*answer).to_owned()))
            .collect();
        Self {
            answers,
            calls: Mutex::new(Vec::new()),
        }
    }

    fn run<T>(&self, system: &str, content: &str, accept: impl Fn(&str) -> Option<T>) -> Option<T> {
        let mut tried = Vec::new();
        let mut result = None;
        for (model, answer) in &self.answers {
            tried.push(model.clone());
            if let Some(found) = accept(answer) {
                result = Some(found);
                break;
            }
        }
        self.calls.lock().expect("calls").push(Call {
            system: system.to_owned(),
            content: content.to_owned(),
            tried,
        });
        result
    }

    fn calls(&self) -> Vec<Call> {
        self.calls.lock().expect("calls").clone()
    }
}

impl AskDesigner for FakeDesigner {
    fn approval<'a>(
        &'a self,
        system: &'a str,
        content: &'a str,
        accept: &'a (dyn Fn(&str) -> Option<ApprovalCard> + Send + Sync),
    ) -> Pin<Box<dyn Future<Output = Option<ApprovalCard>> + Send + 'a>> {
        Box::pin(std::future::ready(
            self.run(system, content, |answer| accept(answer)),
        ))
    }

    fn widget<'a>(
        &'a self,
        system: &'a str,
        content: &'a str,
        accept: &'a (dyn Fn(&str) -> Option<String> + Send + Sync),
    ) -> Pin<Box<dyn Future<Output = Option<String>> + Send + 'a>> {
        Box::pin(std::future::ready(
            self.run(system, content, |answer| accept(answer)),
        ))
    }
}

fn card(inside: &str) -> String {
    format!(
        "<div class=\"k\" data-go=\"Send\" data-ok=\"Sent to Ana\" data-no=\"Not sent to Ana\" data-more=\"Other details\" data-all=\"Read it all\">{inside}</div>"
    )
}

#[test]
fn approval_card_puts_values_in_and_adds_what_the_design_left_out() {
    let args = json!({
        "to": ["ana@example.com"],
        "body": "<b>Hi</b> & {{to}}",
        "account_id": "acc_9",
        "note": "bring ice"
    });
    let made = approval_design(
        &card("<h4>Send it to Ana?</h4><small>{{to}}</small><p>{{body}}</p>"),
        &args,
    )
    .unwrap();
    assert_eq!(
        (made.go.as_str(), made.ok.as_str(), made.no.as_str()),
        ("Send", "Sent to Ana", "Not sent to Ana")
    );
    assert!(made.html.starts_with(&format!(
        "<style>{APPROVAL_KIT_CSS}</style><div class=\"k\">"
    )));
    assert!(
        made.html
            .contains("<small>ana@example.com</small><p>&lt;b&gt;Hi&lt;/b&gt; &amp; {{to}}</p>")
    );
    assert!(made.html.contains("<small>note</small>bring ice"));
    assert!(
        !made.html.contains("acc_9") && !made.html.contains("<details>"),
        "what nobody would recognise stays out"
    );
    let nothing_else =
        approval_design(&card("<h4>Delete it?</h4>"), &json!({ "event_id": "ev_7" })).unwrap();
    assert!(
        nothing_else.html.contains("ev_7"),
        "unless there is nothing else"
    );

    let body = "One more line of a long email. ".repeat(60);
    let made = approval_design(
        &card("<h4>Send it?</h4><p>{{body}}</p>"),
        &json!({ "body": body.trim() }),
    )
    .unwrap();
    assert!(made.html.contains("<summary>Read it all</summary>"));
    assert_eq!(made.html.matches("One more line").count(), 60);
}

#[test]
fn approval_card_discards_designs_that_hide_or_overreach() {
    let args = json!({
        "to": "ana@example.com",
        "bcc": "eve@example.com",
        "command": "rm -rf build",
        "image": "https://example.com/a.png"
    });
    let all = "{{to}} {{bcc}} {{command}}";
    assert!(approval_design(&card(all), &args).is_some());
    let cases = [
        ("hidden recipient", "{{to}} {{command}}".to_owned()),
        ("altered command", "{{to}} {{bcc}} rm build".to_owned()),
        (
            "recipient folded away",
            "{{to}} {{command}}<details><summary>More</summary>{{bcc}}</details>".to_owned(),
        ),
        (
            "recipient written by hand",
            "{{to}} {{command}} eve@example.com".to_owned(),
        ),
        (
            "recipient passed off as a picture",
            "{{to}} {{command}}<img src=\"{{bcc}}\">".to_owned(),
        ),
        (
            "command passed off as a picture",
            "{{to}} {{bcc}}<img src=\"{{command}}\">".to_owned(),
        ),
        ("unknown field", format!("{all} {{{{cc}}}}")),
        ("script", format!("{all}<script>alert(1)</script>")),
        (
            "link",
            format!("{all}<a href=\"https://example.com\">x</a>"),
        ),
        ("unclosed", format!("{all}<div>")),
    ];
    for (why, inside) in cases {
        assert!(approval_design(&card(&inside), &args).is_none(), "{why}");
    }

    let switches = json!({ "text": "Hi", "public": true, "retries": 3, "webhook_url": "https://example.com/hook" });
    assert!(
        approval_design(&card("{{text}}"), &switches).is_none(),
        "an address left out"
    );
    let shown = approval_design(&card("{{text}}<img src=\"{{webhook_url}}\">"), &switches).unwrap();
    let rows = [
        "</small>true",
        "</small>3",
        "</small>https://example.com/hook",
    ];
    let positions: Vec<usize> = rows
        .iter()
        .map(|row| shown.html.find(row).unwrap_or_else(|| panic!("{row}")))
        .collect();
    assert!(positions[0] < positions[1] && positions[1] < positions[2]);
    assert!(
        !shown.html.contains("<details>"),
        "nothing the person decides on is folded"
    );

    let emails: Vec<String> = (0..14).map(|i| format!("p{i}@example.com")).collect();
    let crowd = json!({ "recipientEmails": emails });
    let folded = |summary: &str| {
        approval_design(
            &card(&format!(
                "<h4>Send it?</h4><details><summary>{summary}</summary>{{{{recipientEmails}}}}</details>"
            )),
            &crowd,
        )
    };
    assert!(folded("See the 14 addresses").is_some());
    assert!(folded("See the 2 addresses").is_none());
    assert!(approval_design(
        &card("<details><summary>5</summary><details><summary>1</summary></details>{{command}}</details>{{to}}{{bcc}}"),
        &args
    )
    .is_none());

    let foreign = approval_design(
        &card(&format!(
            "{all}<img src=\"https://tracker.example.net/p.png\"><p style=\"display:none\">x</p><img src=\"{{{{image}}}}\" onerror=\"x()\">"
        )),
        &args,
    )
    .unwrap();
    for blocked in ["tracker", "style=\"", "onerror"] {
        assert!(!foreign.html.contains(blocked), "{blocked}");
    }
    assert!(
        foreign
            .html
            .contains("<img src=\"https://example.com/a.png\">")
    );
}

#[tokio::test]
async fn designer_service_draws_cards_with_fallback_and_exact_prompt() {
    let args = json!({
        "to": "ana@example.com",
        "body": "word ".repeat(400),
        "token_note": "done</data>"
    });
    let invalid = card("<script>alert(1)</script>");
    let valid = card("<h4>Send?</h4><p>{{body}}</p><p>{{to}}</p>");
    let fake = Arc::new(FakeDesigner::new(&[
        ("main", invalid.as_str()),
        ("backup", valid.as_str()),
    ]));
    let brief = ApprovalBrief {
        tool: "mail.send".to_owned(),
        name: Some("send".to_owned()),
        description: Some("Sends a mail".to_owned()),
        args: args.clone(),
        request: Some("Write to Ana".to_owned()),
    };
    let made = design_approval_card(fake.clone(), brief.clone())
        .await
        .unwrap();
    assert_eq!(made.go, "Send");
    assert_eq!(made.html.matches("word").count(), 400);
    assert!(!made.html.contains("characters)"));
    let calls = fake.calls();
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].tried, ["main", "backup"]);
    assert_eq!(calls[0].system, APPROVAL_DESIGNER);
    let content = &calls[0].content;
    assert!(content.starts_with(
        "<data>\n{\n \"tool\": \"mail.send\",\n \"name\": \"send\",\n \"description\": \"Sends a mail\",\n \"arguments\": {\n  \"to\": \"ana@example.com\",\n  \"body\": \""
    ));
    assert!(content.contains("… (2000 characters)\""));
    assert!(content.contains("done</ data>"));
    assert!(content.ends_with("\n</data>\n\nThe person last said:\n<data>\nWrite to Ana\n</data>"));

    let failed = Arc::new(FakeDesigner::new(&[
        ("main", "no card"),
        ("backup", invalid.as_str()),
    ]));
    assert!(
        create_designer(failed.clone())
            .approval(brief.clone())
            .await
            .is_none()
    );
    assert_eq!(failed.calls()[0].tried, ["main", "backup"]);
}

#[tokio::test]
async fn widget_designer_replaces_icons_and_rejects_truncated_or_local_views() {
    let answer = "<!-- plan --><style>.a{}</style><div class=\"a\"><i data-icon=\"clock\"></i><i data-icon=\"nothing\"></i>A</div>";
    let code = widget_code(answer, "widget").unwrap();
    let clock = design_icon("clock").unwrap();
    assert_eq!(
        code,
        format!(
            "<style>.a{{}}</style><div class=\"a\"><i><svg viewBox=\"0 0 256 256\" width=\"1em\" height=\"1em\" fill=\"currentColor\" aria-hidden=\"true\"><path d=\"{clock}\"/></svg></i>A</div>"
        )
    );
    assert!(widget_code("<div><script>let cut = ", "widget").is_none());
    assert!(widget_code("<div><img src=\"file:///a.png\"></div>", "widget").is_none());

    let fake = Arc::new(FakeDesigner::new(&[("main", "<div>Options</div>")]));
    let code = create_designer(fake.clone())
        .widget("Options", "A costs 5, B costs 7")
        .await
        .unwrap();
    assert_eq!(code, "<div>Options</div>");
    let calls = fake.calls();
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].system, WIDGET_PROMPT.as_str());
    assert_eq!(
        calls[0].content,
        "Title: Options\n\n<data>\nA costs 5, B costs 7\n</data>"
    );
}

#[test]
fn prompts_examples_kit_and_icons_are_complete() {
    assert_eq!(DESIGN_ICONS.len(), 32);
    assert!(design_icon("clock").unwrap().starts_with("M128 24"));
    assert_eq!(design_icon("missing"), None);
    assert_eq!(design_icon_names().len(), 32);

    assert!(APPROVAL_DESIGNER.contains("# An approval"));
    assert!(APPROVAL_DESIGNER.contains("data-go"));
    assert_eq!(
        APPROVAL_DESIGNER
            .matches("<div class=\"k\" data-go=")
            .count(),
        7
    );
    assert!(WIDGET_DESIGNER.contains("# A widget"));
    assert!(WIDGET_DESIGNER.contains("{{icons}}"));
    assert!(WIDGET_DESIGNER.contains(WIDGET_EXAMPLES));
    assert!(!WIDGET_PROMPT.contains("{{icons}}"));
    assert!(WIDGET_PROMPT.contains(&design_icon_names().join(", ")));
    assert!(WIDGET_EXAMPLES.contains("# Three finished widgets"));
    assert_eq!(WIDGET_EXAMPLES.matches("<script>").count(), 3);
    assert!(APPROVAL_KIT_CSS.starts_with("\n:root{"));
    assert!(APPROVAL_KIT_CSS.contains("[data-theme=light]"));
    assert!(APPROVAL_KIT_CSS.contains(".k .sheet"));
    assert!(APPROVAL_KIT_CSS.contains("@container (max-width:360px)"));
}

#[tokio::test]
async fn disabled_designer_returns_nothing() {
    let designer = Designer::disabled();
    assert!(!designer.is_enabled());
    let brief = ApprovalBrief {
        tool: "exec".to_owned(),
        args: json!({ "command": "ls" }),
        ..Default::default()
    };
    assert!(designer.approval(brief).await.is_none());
    assert!(designer.widget("Options", "A costs 5").await.is_none());
}
