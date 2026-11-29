// Home page: show the connector URL and open a room.

const mcpUrl = `${location.origin}/mcp`;
document.getElementById("mcp-url").textContent = mcpUrl;
for (const el of document.querySelectorAll(".mcp-inline")) el.textContent = mcpUrl;

const toast = document.getElementById("toast");
let toastTimer;
function say(text) {
  toast.textContent = text;
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (toast.hidden = true), 2600);
}

document.getElementById("copy-mcp").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(mcpUrl);
    say("Connector URL copied.");
  } catch {
    say("Couldn't copy. Select the URL and copy it yourself.");
  }
});

const openBtn = document.getElementById("open-room");
const note = document.getElementById("open-note");
openBtn.addEventListener("click", async () => {
  openBtn.disabled = true;
  openBtn.textContent = "Opening…";
  try {
    const res = await fetch("/api/rooms", { method: "POST" });
    const body = await res.json();
    if (!res.ok) throw new Error(body.message ?? "Couldn't open a room.");
    location.assign(`/r/${body.code}#host=${body.hostKey}`);
  } catch (e) {
    openBtn.disabled = false;
    openBtn.textContent = "Open a room";
    note.textContent = e.message;
  }
});
