/** Said in the voice's language when something on the call screen needs the person. */
const PHRASES: Record<string, { question: string; approval: string; handoff: string }> = {
  en: {
    question: "I left you a question on the screen.",
    approval: "I need your approval on the screen.",
    handoff: "I need you to take over the browser on the screen.",
  },
  es: {
    question: "Te dejé una pregunta en la pantalla.",
    approval: "Necesito tu aprobación en la pantalla.",
    handoff: "Necesito que tomes el control del navegador en la pantalla.",
  },
  fr: {
    question: "Je t'ai laissé une question à l'écran.",
    approval: "J'ai besoin de ton accord à l'écran.",
    handoff: "J'ai besoin que tu prennes la main sur le navigateur à l'écran.",
  },
  de: {
    question: "Ich habe dir eine Frage auf dem Bildschirm gestellt.",
    approval: "Ich brauche deine Freigabe auf dem Bildschirm.",
    handoff: "Bitte übernimm den Browser auf dem Bildschirm.",
  },
  pt: {
    question: "Deixei uma pergunta para você na tela.",
    approval: "Preciso da sua aprovação na tela.",
    handoff: "Preciso que você assuma o navegador na tela.",
  },
};

export type OnScreen = keyof (typeof PHRASES)[string];

export function onScreenPhrase(kind: OnScreen, language = "en"): string {
  return (PHRASES[language.split(/[-_]/)[0] ?? ""] ?? PHRASES["en"]!)[kind];
}
