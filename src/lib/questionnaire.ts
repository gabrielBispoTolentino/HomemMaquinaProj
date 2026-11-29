import { Capacitor } from "@capacitor/core";
import questionnaireFile from "../assets/questionario.html" with { type: "file" };
import { APP_VERSION, openStudyDialog } from "./study";

// The study's questionnaire (src/assets/questionario.html) is a page of its own that sends its answers to Supabase
// itself. "Questionário" opens it in the system browser:
// - the desktop app hands it to main.cjs, which copies it out of the app and opens it (window.__QUESTIONARIO__);
// - the browser build opens it in a new tab, passing the app's version in ?app=;
// - the phone apps can't give a file inside the app to the browser, so they open the copy published on GitHub Pages
//   (.github/workflows/pages.yml); a link outside the app opens in the system browser, as with updates (updates.ts).

// With { type: "file" } the import is the built file's path, though the types take any .html for a page bundle.
const questionnaireUrl = questionnaireFile as unknown as string;

type QuestionnaireBridge = { open: (file: string) => Promise<void> };

export const QUESTIONNAIRE_URL = `${questionnaireUrl}?app=${encodeURIComponent(APP_VERSION)}`;
const PUBLISHED_URL = `https://gabrielbispotolentino.github.io/HomemMaquinaProj/questionario.html?app=${encodeURIComponent(APP_VERSION)}`;

export async function openQuestionnaire(): Promise<"browser" | "window"> {
  const bridge = (window as { __QUESTIONARIO__?: QuestionnaireBridge }).__QUESTIONARIO__;
  if (bridge) {
    await bridge.open(questionnaireUrl.split("/").pop() ?? "");
    return "browser";
  }
  if (Capacitor.isNativePlatform()) {
    // Without a connection the page can't load (nor send), so the window over the app is the fallback.
    if (!navigator.onLine) {
      openStudyDialog({ kind: "form" });
      return "window";
    }
    window.location.href = PUBLISHED_URL;
    return "browser";
  }
  if (window.open(QUESTIONNAIRE_URL, "_blank")) return "browser";
  openStudyDialog({ kind: "form" });
  return "window";
}
