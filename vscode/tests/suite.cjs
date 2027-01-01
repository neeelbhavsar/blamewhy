const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vscode = require("vscode");

const file = path.join(process.env.BLAMEWHY_REPO, "pay.js");

async function hoverText(uri, line) {
  const hovers = await vscode.commands.executeCommand(
    "vscode.executeHoverProvider",
    uri,
    new vscode.Position(line, 2),
  );
  return hovers.flatMap((h) => h.contents.map((c) => c.value ?? c)).join("\n");
}

const page = () => {
  const docs = vscode.workspace.textDocuments.filter((d) => d.uri.scheme === "blamewhy");
  return docs.at(-1)?.getText() ?? "";
};

const tests = {
  async "hover shows the commit"(doc) {
    const text = await hoverText(doc.uri, 1);
    assert.match(text, /cap retries/);
    assert.match(text, /Show details/);
  },
  async "hover follows lines moved by unsaved edits"(doc, editor) {
    await editor.edit((e) => e.insert(new vscode.Position(0, 0), "// new\n"));
    assert.ok(doc.isDirty);
    assert.doesNotMatch(await hoverText(doc.uri, 0), /Show details/);
    assert.match(await hoverText(doc.uri, 3), /cap retries/);
    await vscode.commands.executeCommand("workbench.action.files.revert");
  },
  async "hover can be turned off"(doc) {
    const config = vscode.workspace.getConfiguration("blamewhy");
    await config.update("hover.enabled", false, vscode.ConfigurationTarget.Global);
    assert.doesNotMatch(await hoverText(doc.uri, 1), /Show details/);
    await config.update("hover.enabled", undefined, vscode.ConfigurationTarget.Global);
  },
  async "the command opens the full details"(_doc, editor) {
    editor.selection = new vscode.Selection(1, 0, 1, 0);
    await vscode.commands.executeCommand("blamewhy.showLine");
    assert.match(page(), /pay\.js:2[\s\S]*Stripe bans clients that retry more\./);
  },
  async "the diff command explains changed lines"(doc) {
    fs.writeFileSync(file, "const url = 1;\nconst limit = 50;\nsend(url);\n");
    await vscode.window.showTextDocument(doc, vscode.ViewColumn.One);
    await vscode.commands.executeCommand("blamewhy.diff");
    assert.match(page(), /pay\.js:2\n {2}- const limit = 3;/);
  },
};

exports.run = async () => {
  let failed = 0;
  for (const [name, test] of Object.entries(tests)) {
    const doc = await vscode.workspace.openTextDocument(file);
    const editor = await vscode.window.showTextDocument(doc, vscode.ViewColumn.One);
    try {
      await test(doc, editor);
      console.log(`ok - ${name}`);
    } catch (err) {
      failed++;
      console.log(`FAILED - ${name}\n${err.stack}`);
    }
  }
  if (failed) throw new Error(`${failed} editor tests failed`);
};
