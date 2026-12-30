//! Views: widgets drawn by the designer, approval cards, validation rules and view media.

pub mod designer;
pub mod media;
pub mod rules;
mod text;

use std::sync::Arc;

use kou_protocol::ApprovalCard;

pub use designer::{
    APPROVAL_DESIGNER, APPROVAL_KIT_CSS, ApprovalBrief, ApprovalDesign, AskDesigner, DESIGN_ICONS,
    Designer, WIDGET_DESIGNER, WIDGET_EXAMPLES, WIDGET_PROMPT, approval_design, create_designer,
    design_icon, design_icon_names, widget_code,
};
pub use media::{MAX_VIEW_MEDIA_BYTES, ViewMedia, ViewMediaError, read_view_media};
pub use rules::{OWN_CARD, ViewFormat, ViewInput, validate_view, view_format};

#[derive(Debug, Clone, PartialEq)]
pub struct RenderedView {
    pub title: String,
    pub code: String,
    pub format: ViewFormat,
}

/// Validates a widget and resolves its wire format.
pub fn render_view(input: ViewInput) -> Result<RenderedView, String> {
    if let Some(reason) = validate_view(&input) {
        return Err(reason);
    }
    let format = view_format(&input.code);
    Ok(RenderedView {
        title: input.title,
        code: input.code,
        format,
    })
}

/// Serves an image referenced by a view with the baseline validation and size cap.
pub fn serve_media(raw_path: &str) -> Result<ViewMedia, ViewMediaError> {
    read_view_media(raw_path)
}

/// Draws one approval card through the injected answerer with its fallback policy.
pub async fn design_approval_card(
    ask: Arc<dyn AskDesigner>,
    brief: ApprovalBrief,
) -> Option<ApprovalCard> {
    create_designer(ask).approval(brief).await
}
