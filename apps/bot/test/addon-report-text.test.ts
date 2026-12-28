import assert from "node:assert/strict";
import test from "node:test";
import { reportText } from "../src/addon-report.ts";

test("temporary and ordinary Discord links leave no attachment address in a report", () => {
  for (const url of [
    "http://cdn.discordapp.com/attachments/1/2/shot.png",
    "https://media.discordapp.net/ephemeral-attachments/1/2/shot.png?ex=abc",
    "https://cdn.discordapp.com/ephemeral-attachments/1/2/shot.png",
  ]) {
    assert.equal(reportText(`Orders vanish. ${url}`), "Orders vanish. [attachment link]");
    assert.equal(reportText(`<@123> <#456> <@&789> ${url}`), "");
  }
});

test("a mention or attachment on its own has no report text", () => {
  assert.equal(reportText("<@!123>"), "");
  assert.equal(reportText("<#456>\n<@&789>"), "");
  assert.equal(reportText("<@123> Timer stays at 10."), "@mention Timer stays at 10.");
});

test("Discord formatting cannot turn a placeholder into a report", () => {
  assert.equal(reportText("**<@123>**"), "");
  assert.equal(reportText("> ~~<#123>~~ ||<@!123>||"), "");
  assert.equal(reportText("**<@123>** 漏洞"), "**@mention** 漏洞");
});

test("numbered lists and a partial placeholder do not supply report text", () => {
  assert.equal(reportText("1. **<@123>**\n2. <#456>"), "");
  assert.equal(reportText("1. **<@123>** Timer stuck"), "1. **@mention** Timer stuck");
  assert.equal(reportText("*".repeat(1497) + "<@123>"), "");
  assert.equal(reportText("*".repeat(1497) + "<@123> outside the limit"), "");
});

test("an empty final list item does not turn a mention into a report", () => {
  for (const last of ["2. ", "2.", "2)", "> 2.\t", "2.\n"]) {
    assert.equal(reportText(`1. <@123>\n${last}`), "");
  }

  assert.equal(reportText("1. <@123>\n2. Timer stuck"), "1. @mention\n2. Timer stuck");
  assert.equal(reportText("0.14.11"), "0.14.11");
});
