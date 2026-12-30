use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};

use super::{ClaudeOptions, Session};
use crate::llm::native::claude_stream::ClaudeStream;
use crate::llm::native::client::{NativeRequest, NativeSession};
use crate::llm::native::tool_server::ToolServer;

pub(crate) fn start(request: NativeRequest, options: ClaudeOptions) -> Arc<dyn NativeSession> {
    let stream = Arc::new(ClaudeStream::new());
    let tools_handle: Arc<Mutex<Option<Arc<ToolServer>>>> = Arc::new(Mutex::new(None));
    {
        let handle = tools_handle.clone();
        stream.set_name_of(move |name| {
            handle
                .lock()
                .ok()
                .and_then(|guard| guard.as_ref().map(|server| server.name_of(name)))
                .unwrap_or_else(|| name.to_owned())
        });
    }
    let session = Arc::new(Session {
        stream,
        tools: tools_handle,
        program: Arc::new(Mutex::new(None)),
        files: Arc::new(Mutex::new(None)),
        writer: Arc::new(Mutex::new(None)),
        closed: AtomicBool::new(false),
    });
    let launch_session = session.clone();
    tokio::spawn(async move {
        launch_session.launch(request, options).await;
    });
    session
}
