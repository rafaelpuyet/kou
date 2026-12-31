//! Said in the voice's language when something on the call screen needs the person.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OnScreen {
    Approval,
    Handoff,
}

const EN: (&str, &str) = (
    "I need your approval on the screen.",
    "I need you to take over the browser on the screen.",
);
const ES: (&str, &str) = (
    "Necesito tu aprobación en la pantalla.",
    "Necesito que tomes el control del navegador en la pantalla.",
);
const FR: (&str, &str) = (
    "J'ai besoin de ton accord à l'écran.",
    "J'ai besoin que tu prennes la main sur le navigateur à l'écran.",
);
const DE: (&str, &str) = (
    "Ich brauche deine Freigabe auf dem Bildschirm.",
    "Bitte übernimm den Browser auf dem Bildschirm.",
);
const PT: (&str, &str) = (
    "Preciso da sua aprovação na tela.",
    "Preciso que você assuma o navegador na tela.",
);

pub fn on_screen_phrase(kind: OnScreen, language: &str) -> &'static str {
    let base = language
        .split(['-', '_'])
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    let phrases = match base.as_str() {
        "es" => ES,
        "fr" => FR,
        "de" => DE,
        "pt" => PT,
        _ => EN,
    };
    match kind {
        OnScreen::Approval => phrases.0,
        OnScreen::Handoff => phrases.1,
    }
}
