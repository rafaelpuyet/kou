function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case "\"":
        return "&quot;";
      default:
        return "&#39;";
    }
  });
}

function pageHtml(title: string, message: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title></head><body><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p></body></html>`;
}

export function successHtml(email: string): string {
  const message =
    email === ""
      ? "Your Google account is connected. You can close this window and return to Kou."
      : `Connected as ${email}. You can close this window and return to Kou.`;
  return pageHtml("Google account connected", message);
}

export function errorHtml(message: string): string {
  return pageHtml("Google authorization failed", message);
}
