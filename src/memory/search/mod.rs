pub mod chunker;
pub mod embedder;
pub mod embedder_select;
pub mod http;
pub mod index_query;
pub mod index_store;
pub mod live;
pub mod onnx_embedder;
pub mod paths;
pub mod provisioning;
mod provisioning_worker;
pub mod reranker;
mod reranker_local;
pub mod retrieve;
pub mod tool;

pub use chunker::{SECTION_MAX_CHARS, TextSection, chunk_id, chunk_text, split_sections};
pub use embedder::{
    DEFAULT_EMBEDDING_DTYPE, DEFAULT_EMBEDDING_MODEL, DEFAULT_EMBEDDING_SIZE_MB, Embedder,
    HashingEmbedder, HttpEmbedder, ResilientEmbedder, resilient_embedder,
};
pub use embedder_select::{
    EmbedderChoice, EmbedderKind, build_configured_embedder, build_embedder, embedder_from_config,
    resilient_embedder_from_config, select_embedder,
};
pub use http::{HttpJsonTransport, HttpResponse, ReqwestTransport};
pub use index_query::{fts_search, search_vector};
pub use index_store::{
    ChunkHit, IndexResult, MemoryRoot, embedding_to_blob, index_memory, open_index,
};
pub use live::{LiveMemoryModels, MemoryConfigSource};
pub use onnx_embedder::OnnxEmbedder;
pub use paths::{SearchPaths, is_excluded_dir, search_paths_for};
pub use provisioning::{
    EnsureOptions, LocalModelState, LocalModelStatus, MemoryModelsStatus, MemoryPrepareOptions,
    MemoryProvisioner, MemoryProvisionerDeps, ModelKind, resolve_local_embedder_model,
    resolve_local_reranker_model,
};
pub use reranker::{
    DEFAULT_RERANKER_DTYPE, DEFAULT_RERANKER_MODEL, DEFAULT_RERANKER_SIZE_MB, HttpReranker,
    MAX_RERANK_TOKENS, RerankResult, Reranker, RerankerChoice, RerankerKind, ResilientReranker,
    build_reranker, reranker_from_config, resilient_reranker,
};
pub use reranker_local::LocalReranker;
pub use retrieve::{
    MemorySearchHit, SearchQuery, search_markdown, search_markdown_with_reranker, search_memory,
    search_memory_with_reranker,
};
pub use tool::{
    HIGHLIGHT_CHARS, MAX_LANE, MemorySearchTool, SearchInputs, SearchQueryInput,
    execute_memory_search, execute_search_inputs, format_search_results, parse_search_query,
    search_inputs, search_inputs_from_json, search_terms,
};
