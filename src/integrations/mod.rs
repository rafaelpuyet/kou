//! The read-only Google integration: OAuth connection for Gmail and Calendar, its token store,
//! callback HTML, gateway route helpers and the `gmail` and `calendar` agent tools.
pub mod google;
pub mod google_html;
pub mod http;
pub mod routes;
pub mod token_store;
pub mod tools;

pub use google::{
    AuthStart, DEFAULT_REDIRECT_URI, GOOGLE_SCOPES, GoogleCallbackResult, GoogleIntegrationError,
    GoogleIntegrationStatus, GoogleOptions, GoogleService,
};
pub use google_html::{error_html, success_html};
pub use http::{HttpClient, HttpRequest, HttpResponse, ReqwestHttp};
pub use routes::{authed_router, public_router};
pub use token_store::GoogleTokenRecord;
pub use tools::create_google_tools;
