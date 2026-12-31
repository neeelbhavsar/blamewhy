import { spawn } from "node:child_process";

/** The command that hands `url` to the default browser, without a shell. */
export function openCommand(
  url: string,
  platform: NodeJS.Platform = process.platform,
): [command: string, args: string[]] {
  const { protocol, href } = new URL(url);
  // The URL comes from an API response; never let it launch a file or an app.
  if (protocol !== "https:" && protocol !== "http:") {
    throw new Error("not a web address");
  }
  if (platform === "win32") return ["rundll32", ["url.dll,FileProtocolHandler", href]];
  return [platform === "darwin" ? "open" : "xdg-open", [href]];
}

/** Open `url` in the default browser, resolving once the opener has started. */
export async function openUrl(url: string): Promise<void> {
  const [command, args] = openCommand(url);
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, { detached: true, stdio: "ignore" });
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}
