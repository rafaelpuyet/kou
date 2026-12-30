pub mod approval_card;
#[allow(clippy::module_inception)]
pub mod designer;
pub mod examples;
pub mod icons;
pub mod kit;
pub mod prompts;

pub use approval_card::{ApprovalDesign, approval_design};
pub use designer::{
    ApprovalBrief, AskDesigner, Designer, WIDGET_PROMPT, create_designer, widget_code,
};
pub use examples::WIDGET_EXAMPLES;
pub use icons::{DESIGN_ICONS, design_icon, design_icon_names};
pub use kit::APPROVAL_KIT_CSS;
pub use prompts::{APPROVAL_DESIGNER, WIDGET_DESIGNER};
