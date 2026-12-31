use std::fs;

use kou::view::{
    MAX_VIEW_MEDIA_BYTES, OWN_CARD, ViewFormat, ViewInput, read_view_media, render_view,
    serve_media, validate_view, view_format,
};
fn input(title: &str, code: &str) -> ViewInput {
    ViewInput {
        title: title.to_owned(),
        code: code.to_owned(),
    }
}

fn rejects(title: &str, code: &str) -> String {
    validate_view(&input(title, code)).unwrap_or_default()
}

#[test]
fn view_rules_accept_rich_widgets_and_reject_empty_local_and_oversized() {
    let code = r#"<script src="https://cdn.example.test/chart.js"></script><link rel="stylesheet" href="https://fonts.example.test/a.css"><style>@import url("https://example.test/theme.css");.grid{display:grid}</style><script>const ready = { ok: true };</script><div class="grid" style="color: var(--kou-accent)">ok</div><form data-prompt="Book {when}"><input name="when" type="date"><button type="submit">Book</button></form>"#;
    assert_eq!(rejects("Dashboard", code), "");
    assert_eq!(view_format(code), ViewFormat::Html);
    assert_eq!(
        view_format("  <svg viewBox=\"0 0 10 10\"></svg>"),
        ViewFormat::Svg
    );
    assert_eq!(view_format("<div><svg></svg></div>"), ViewFormat::Html);
    assert_eq!(
        rejects("Remote", "<img src=\"https://example.test/photo.png\">"),
        ""
    );

    let rendered = render_view(input("Options", &format!("{OWN_CARD}<div>ok</div>"))).unwrap();
    assert_eq!(rendered.format, ViewFormat::Html);
    assert!(rendered.code.starts_with(OWN_CARD));

    assert_eq!(rejects("  ", "<p>ok</p>"), "title is empty");
    assert_eq!(rejects("Test", "  "), "code is empty");
    for code in [
        "<img src=\"file:///C:/Users/example/photo.png\">",
        "<a href=\"file:///C:/Users/example/secret.txt\">secret</a>",
        "<div style=\"background:url(file:///C:/Users/example/photo.png)\"></div>",
    ] {
        assert!(
            rejects("Test", code).contains("local file references"),
            "{code}"
        );
    }
    let big = format!("<div>{}</div>", "x".repeat(200_001));
    let reason = rejects("Test", &big);
    assert!(reason.contains("code exceeds 200000 characters"));
    assert!(reason.contains(&big.len().to_string()));
    assert!(render_view(input("Test", &big)).is_err());
}

#[test]
fn media_serves_only_absolute_images_within_limits() {
    let dir = tempfile::tempdir().unwrap();
    let image = dir.path().join("photo.PNG");
    fs::write(&image, [1u8, 2, 3]).unwrap();
    let path = image.to_string_lossy().into_owned();
    let served = serve_media(&format!("  {path}  ")).unwrap();
    assert_eq!(served.content_type, "image/png");
    assert_eq!(served.bytes, vec![1, 2, 3]);
    assert_eq!(read_view_media(&path).unwrap(), served);

    let error = |raw: &str| read_view_media(raw).unwrap_err();
    for raw in ["", "  ", "relative.png"] {
        let failure = error(raw);
        assert_eq!(
            (failure.status, failure.error),
            (403, "path must be absolute")
        );
    }
    let notes = dir.path().join("notes.txt");
    fs::write(&notes, "text").unwrap();
    let failure = error(&notes.to_string_lossy());
    assert_eq!(
        (failure.status, failure.error),
        (415, "only image files are allowed")
    );
    let missing = error(&dir.path().join("missing.png").to_string_lossy());
    assert_eq!((missing.status, missing.error), (404, "file not found"));
    let folder = dir.path().join("folder.png");
    fs::create_dir(&folder).unwrap();
    assert_eq!(error(&folder.to_string_lossy()).status, 404);

    let big = dir.path().join("big.png");
    fs::File::create(&big)
        .unwrap()
        .set_len(MAX_VIEW_MEDIA_BYTES + 1)
        .unwrap();
    let failure = error(&big.to_string_lossy());
    assert_eq!(
        (failure.status, failure.error),
        (413, "image exceeds 20 MB")
    );
}
