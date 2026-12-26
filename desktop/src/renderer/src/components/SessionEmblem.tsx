import { useEffect, useRef } from "react";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { useI18n } from "../i18n";
import { chatKey } from "../store/chat";
import { useSessionsStore } from "../store/sessions";
import { Icon } from "./Icon";
import { KouAvatar } from "./KouAvatar";

const paths = {
  athena:
    "M13 34C14 12 45 10 53 31L58 35L35 34L32 52L21 60L25 38ZM39 38H52L45 41L53 47H49L47 55L39 54L36 50Z M13 38L21 41Q19 53 4 57Q12 48 13 38Z M3 34C2 7 30 -6 49 9L45 16Q24 5 11 29Z",
  zeus:
    "M6 31Q5 23 13 19L8 18Q14 9 26 10Q35 0 51 9L45 11L59 16L52 23Q43 23 35 17Q32 24 22 26L19 33ZM35 23L51 27L43 30L51 37L41 36Q39 32 30 35ZM26 30Q27 41 38 38L52 42Q56 53 44 62L42 52L36 60Q24 54 22 43Z M10 35H21L13 44H20L3 61L9 48H2Z",
  poseidon:
    "M32 1L41 18L35 15V36Q48 35 49 22L43 24L53 7L61 25L55 22Q54 42 35 44L36 61H28L29 44Q10 42 9 22L3 25L11 7L21 24L15 22Q16 35 29 36V15L23 18Z",
  artemis:
    "M36 3C9 18 23 53 55 44A28 28 0 1 1 36 3ZM46 7Q47 20 60 22Q47 23 46 37Q44 23 31 22Q44 20 46 7Z",
  apollo:
    "M4 6Q22 7 17 29Q13 43 29 44V19H21V13H43V19H35V44Q51 43 47 29Q42 7 60 6Q52 15 56 28Q61 49 39 51L45 59H19L25 51Q3 49 8 28Q12 15 4 6ZM21 23H25V40H21ZM39 23H43V40H39Z",
  hermes:
    "M2 5Q14 12 37 13Q59 14 59 40L43 59L30 56L42 41C19 41 11 32 9 27L34 30Q10 23 6 17L34 22Q7 14 2 5ZM7 53L24 44L32 45L21 54Z",
  hestia:
    "M29 2Q52 13 42 34Q51 30 52 20C67 44 47 58 36 60Q48 47 31 34Q35 42 25 47Q21 54 28 61C8 57 1 40 14 22Q11 36 20 35C16 19 33 16 29 2Z",
  helios:
    "M32 1L39 14L54 10L50 25L63 32L50 39L54 54L39 50L32 63L25 50L10 54L14 39L1 32L14 25L10 10L25 14ZM32 18A14 14 0 1 0 32 46A14 14 0 1 0 32 18ZM32 24A8 8 0 1 0 32 40A8 8 0 1 0 32 24Z",
  ares: "M4 20Q32 -11 60 20L53 28Q32 7 11 28ZM13 32Q32 11 51 32L48 51L38 59L41 39L47 33L35 36L32 53L29 36L17 33L23 39L26 59L16 51Z",
  perseus: "",
  medusa:
    "M32 16Q25 24 18 25L19 39Q20 49 32 56Q44 49 45 39L46 25Q39 24 32 16ZM21 30L30 33Q29 39 21 34ZM43 30L34 33Q35 39 43 34ZM26 45Q32 42 38 45Q32 49 26 45Z",
};
const medusaSnake =
  "M30 13C26 1 12 0 7 9L3 9L1 17L9 16L12 12Q18 6 23 13C21 20 11 17 6 24C-2 35 12 37 10 44Q8 48 3 43C3 56 19 54 16 43C14 36 8 35 12 28L14 26Q26 23 30 13ZM16 53Q22 54 18 62Q28 61 26 55L20 49Z";
export type Mark = keyof typeof paths;
export const marks = Object.keys(paths) as Mark[];

const colors: Record<Exclude<Mark, "perseus">, string> = {
  athena: "light-dark(#436d65, #92c6b8)",
  zeus: "light-dark(#506488, #abbfe5)",
  poseidon: "light-dark(#347584, #89c8d5)",
  artemis: "light-dark(#79608c, #ceb2df)",
  apollo: "light-dark(#946329, #e5bd84)",
  hermes: "light-dark(#53768d, #a3c9df)",
  hestia: "light-dark(#ad5437, #efa388)",
  helios: "light-dark(#916d1e, #e5c675)",
  ares: "light-dark(#994855, #df98a3)",
  medusa: "light-dark(#3d7066, #8fc4b6)",
};

export function emblemColor(mark: Mark = "athena"): string {
  return mark === "perseus" ? "var(--accent)" : colors[mark];
}

type Assignments = Record<string, Mark>;
const useChoices = create(
  persist(
    () => ({
      choices: {} as Assignments,
      automatic: {} as Assignments,
    }),
    { name: "kou.session-emblems.v1" },
  ),
);

export function useEmblems() {
  const profiles = useSessionsStore((s) => s.byInstance);
  const { choices, automatic } = useChoices();
  useEffect(() => {
    const next = { ...automatic };
    let dirty = false;
    for (const [profile, sessions] of Object.entries(profiles)) {
      const ordered = [...sessions.list].sort(
        (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
      );
      const keys = ordered.map((session) => chatKey(profile, session.id));
      const used = new Set(keys.map((key) => choices[key]).filter(Boolean));
      const pending: string[] = [];
      for (const key of keys) {
        if (choices[key]) continue;
        const mark = automatic[key];
        if (mark && marks.includes(mark) && !used.has(mark)) used.add(mark);
        else pending.push(key);
      }
      for (const [index, key] of pending.entries()) {
        const mark =
          marks.find((m) => !used.has(m)) ??
          automatic[key] ??
          marks[index % marks.length] ??
          "athena";
        used.add(mark);
        if (mark !== automatic[key]) {
          next[key] = mark;
          dirty = true;
        }
      }
    }
    if (dirty) useChoices.setState({ automatic: next });
  }, [profiles, choices, automatic]);
  return (key: string) => choices[key] ?? automatic[key];
}

export function setEmblem(key: string, mark?: Mark): void {
  const choices = { ...useChoices.getState().choices };
  if (mark) choices[key] = mark;
  else delete choices[key];
  useChoices.setState({ choices });
}

export function useEmblem(key: string) {
  return useChoices((s) => s.choices[key] ?? s.automatic[key]);
}

export function SessionEmblem({ mark = "athena", size = 24 }: { mark?: Mark; size?: number }) {
  if (mark === "perseus") return <KouAvatar identity="kou" size={size} />;
  const color = colors[mark];
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 64 64"
      fill={color}
      aria-hidden="true"
      data-emblem={mark}
    >
      <path d={paths[mark]} fillRule="evenodd" />
      {mark === "medusa" && (
        <>
          <path d={medusaSnake} />
          <path d={medusaSnake} transform="translate(64) scale(-1 1)" />
        </>
      )}
    </svg>
  );
}

export function EmblemPicker({
  sessionKey,
  name,
  close,
}: {
  sessionKey: string;
  name: string;
  close: () => void;
}) {
  const { t } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const selected = useEmblem(sessionKey);
  const manualChoice = useChoices((s) => s.choices[sessionKey]);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  function choose(mark?: Mark) {
    setEmblem(sessionKey, mark);
    close();
  }
  return (
    <dialog
      className="emblem-picker"
      ref={dialog}
      onClose={close}
      aria-label={t("sessions.emblem")}
    >
      <header>
        <div className="emblem-picker-heading">
          <span className="emblem-current">
            <SessionEmblem mark={selected} size={32} />
          </span>
          <div>
            <h2>{t("sessions.emblem")}</h2>
            <p>{name}</p>
          </div>
        </div>
        <button type="button" className="icon-btn" aria-label={t("common.close")} onClick={close}>
          <Icon name="x" size={18} />
        </button>
      </header>
      <div className="emblem-grid">
        {marks.map((mark) => (
          <button
            type="button"
            key={mark}
            aria-pressed={manualChoice === mark}
            onClick={() => choose(mark)}
          >
            <SessionEmblem mark={mark} size={34} />
            {t(`emblem.${mark}`)}
          </button>
        ))}
        <button
          type="button"
          className="emblem-auto"
          aria-pressed={!manualChoice}
          aria-label={t("sessions.autoEmblem")}
          title={t("sessions.autoEmblem")}
          onClick={() => choose()}
        >
          <svg
            className="emblem-auto-icon"
            width="32"
            height="32"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M3 7h4c3.5 0 5 10 8.5 10H21" />
            <path d="M18 14l3 3-3 3" />
            <path d="M3 17h4c1.3 0 2.3-.7 3.2-1.8" />
            <path d="M15.2 8.8C16.1 7.7 17.1 7 18.4 7H21" />
            <path d="M18 4l3 3-3 3" />
          </svg>
          <span>{t("emblem.auto")}</span>
        </button>
      </div>
    </dialog>
  );
}
