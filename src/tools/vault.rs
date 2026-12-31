use std::path::PathBuf;
use std::sync::Arc;

use futures_util::future::BoxFuture;
use kou_protocol::PaymentResult;
use serde_json::{Value, json};

use crate::tools::browser::BrowserSession;
use crate::vault::{FieldClassifier, SettledPayment};

use super::context::{GateContext, PreApprover, gated};
use super::params::opt_string;
use super::policy::{Policy, PolicyOptions};
use super::registry::{Tool, ToolError, ToolOutput};
use super::vault_fill::fill_action;
use super::vault_support::{list_with_browser, metadata_action, vault_error};

pub struct VaultTool {
    data_dir: PathBuf,
    browser: Option<Arc<BrowserSession>>,
    gate: Option<GateContext>,
    classifier: Option<Arc<dyn FieldClassifier>>,
}

impl VaultTool {
    pub fn new(data_dir: impl Into<PathBuf>) -> Self {
        VaultTool {
            data_dir: data_dir.into(),
            browser: None,
            gate: None,
            classifier: None,
        }
    }

    pub fn with_browser(mut self, browser: Arc<BrowserSession>) -> Self {
        self.browser = Some(browser);
        self
    }

    pub fn with_gate(mut self, gate: GateContext) -> Self {
        self.gate = Some(gate);
        self
    }

    pub fn with_policy(mut self, policy: Policy) -> Self {
        self.gate = Some(GateContext::new(self.data_dir.clone(), policy));
        self
    }

    pub fn with_approver(mut self, approver: Arc<dyn PreApprover>) -> Self {
        let gate = self.gate.take().unwrap_or_else(|| {
            GateContext::new(self.data_dir.clone(), Policy::new(PolicyOptions::default()))
        });
        self.gate = Some(gate.with_approver(approver));
        self
    }

    pub fn with_classifier(mut self, classifier: Arc<dyn FieldClassifier>) -> Self {
        self.classifier = Some(classifier);
        self
    }

    fn gate(&self) -> GateContext {
        self.gate.clone().unwrap_or_else(|| {
            GateContext::new(self.data_dir.clone(), Policy::new(PolicyOptions::default()))
        })
    }

    async fn tell_result(gate: &GateContext, args: &Value) -> Result<Value, ToolError> {
        let payment = opt_string(args, "payment")?.unwrap_or_default();
        let result = match opt_string(args, "result")?.unwrap_or_default().as_str() {
            "paid" => Some(PaymentResult::Paid),
            "rejected" => Some(PaymentResult::Rejected),
            _ => None,
        };
        let Some(result) = result.filter(|_| !payment.trim().is_empty()) else {
            return Err(ToolError::Failed(
                "vault 'result' requires payment and result".to_owned(),
            ));
        };
        let reason = if result == PaymentResult::Rejected {
            opt_string(args, "reason")?
                .map(|reason| reason.trim().to_owned())
                .filter(|reason| !reason.is_empty())
        } else {
            None
        };
        let settled = gate
            .settled_payment
            .as_ref()
            .map(|callback| callback(payment.trim(), result, reason.as_deref()))
            .unwrap_or(SettledPayment::Missing);
        Ok(match settled {
            SettledPayment::Marked => json!({"status": "marked"}),
            SettledPayment::Already => json!({
                "error": "that payment was already marked; tell the person how it ended yourself"
            }),
            SettledPayment::Missing => json!({
                "error": "that payment is not in the chat; tell the person how it ended yourself"
            }),
        })
    }

    async fn execute(&self, args: &Value) -> Result<Value, ToolError> {
        let action = opt_string(args, "action")?.unwrap_or_default();
        if action == "result" {
            let gate = self.gate();
            let run_gate = gate.clone();
            let browser = self.browser.clone();
            let input = args.clone();
            let run = || async move {
                if let Some(browser) = &browser
                    && let Some(payment) = input.get("payment").and_then(Value::as_str)
                {
                    browser.clear_started_payment(payment.trim());
                }
                Self::tell_result(&run_gate, &input).await
            };
            return gated("vault", &gate, &json!({"action": "result"}), run).await;
        }
        if action == "fill" {
            let Some(browser) = &self.browser else {
                return Ok(json!({
                    "error": "vault fill requires the browser, which is not available in this run"
                }));
            };
            let gate = self.gate();
            return fill_action(
                &self.data_dir,
                &crate::tools::browser::browser_run_key(),
                browser,
                &gate,
                self.classifier.as_deref(),
                args,
            )
            .await;
        }
        if action == "list"
            && let Some(browser) = &self.browser
        {
            let site = browser
                .open_url(&crate::tools::browser::browser_run_key())
                .await;
            let data_dir = self.data_dir.clone();
            let run = || async move {
                Ok::<Value, ToolError>(match list_with_browser(&data_dir, &site) {
                    Ok(value) => value,
                    Err(error) => vault_error(error),
                })
            };
            if let Some(gate) = &self.gate {
                return gated("vault", gate, &json!({"action": "list"}), run).await;
            }
            return run().await;
        }
        metadata_action(&self.data_dir, args)
    }
}

impl Tool for VaultTool {
    fn name(&self) -> &str {
        "vault"
    }

    fn description(&self) -> String {
        "Signs in or pays on the browser's current page with a credential the person saved, without showing you its values. \
         First open the site's sign-in or payment page with `browser`. `list` returns id, title and type of each credential, and `usableHere` for the current page. \
         `fill` (credentialId) asks the person to approve, unless they allowed that one to be used without asking, and types it into the page's fields. \
         An account works only on the site it was saved for; a card works on any payment page and needs `purchase`, because the person decides on that amount. \
         The person may pick another saved account or card, and the result says which with `used`. Every approval takes their PIN, so a locked vault is normal: call `fill` anyway. \
         The result says which fields were `filled` and which are `missing`. It never submits: press the button yourself and check the result. \
         Filling a card returns a `payment` id: once the page confirms or rejects the charge, mark it with `result`, only one time."
            .to_owned()
    }

    fn parameters(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "action": {
                    "type": "string",
                    "enum": ["list", "fill", "result"]
                },
                "credentialId": {"type": "string", "description": "Credential id from `list` (required for 'fill')"},
                "purpose": {"type": "string", "maxLength": 120, "description": "For an account: what you will do there, as a short sentence in the person's language, such as 'To see how much you owe this month.'"},
                "purchase": {
                    "type": "object",
                    "description": "Required to fill a card: what is being paid, exactly as the page shows it",
                    "properties": {
                        "amount": {"type": "number", "exclusiveMinimum": 0, "description": "Total to pay now"},
                        "currency": {"type": "string", "pattern": "^[A-Z]{3}$", "description": "ISO code, such as CLP"},
                        "shop": {"type": "string", "maxLength": 80, "description": "Name of the shop"},
                        "site": {"type": "string", "maxLength": 120, "description": "The shop's domain, when the open page belongs to a payment service"},
                        "recurring": {"type": "string", "maxLength": 100, "description": "Only if it charges again: when, in the person's language"},
                        "items": {
                            "type": "array", "maxItems": 20,
                            "description": "Each product and extra charge, such as shipping",
                            "items": {
                                "type": "object",
                                "properties": {
                                    "name": {"type": "string", "maxLength": 120},
                                    "detail": {"type": "string", "maxLength": 120, "description": "Size, colour, date, quantity"},
                                    "amount": {"type": "number"},
                                    "image": {"type": "string", "maxLength": 2000, "description": "Address of its picture, as seen in the shop"}
                                },
                                "required": ["name"]
                            }
                        }
                    },
                    "required": ["amount", "currency"]
                },
                "payment": {"type": "string", "maxLength": 40, "description": "For `result`: the `payment` that filling the card returned"},
                "result": {"type": "string", "enum": ["paid", "rejected"], "description": "For `result`: `paid` only if the page confirms the charge, `rejected` if it says that it was not charged. If the page does not make it clear, do not call it yet"},
                "reason": {"type": "string", "maxLength": 120, "description": "For `result`, when it was rejected: what the page said, short and in the person's language"}
            },
            "required": ["action"]
        })
    }

    fn gates_itself(&self) -> bool {
        true
    }

    fn run<'a>(&'a self, args: Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let output = self.execute(&args).await?;
            Ok(ToolOutput::text(output.to_string()))
        })
    }
}
