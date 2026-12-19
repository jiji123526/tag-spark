import { chromium } from "playwright";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { writeFile } from "node:fs/promises";

const browser = await chromium.launch({ headless: false, channel: "chrome" });

try {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto("https://www.postype.com");

  const prompt = createInterface({ input: stdin, output: stdout });
  await prompt.question("브라우저에서 구글 로그인 후 포스타입으로 돌아오면 Enter를 누르세요. ");
  prompt.close();

  const state = await context.storageState({ indexedDB: true });
  const isPostype = host => {
    host = host.replace(/^\./, "").toLowerCase();
    return host === "postype.com" || host.endsWith(".postype.com");
  };

  const filtered = {
    cookies: state.cookies.filter(cookie => isPostype(cookie.domain)),
    origins: state.origins.filter(origin => isPostype(new URL(origin.origin).hostname)),
  };

  if (!filtered.cookies.length && !filtered.origins.length) {
    throw new Error("포스타입 로그인 정보를 찾지 못했습니다.");
  }

  await writeFile("/tmp/postype-auth-state.json", JSON.stringify(filtered));
  console.log("저장 완료: /tmp/postype-auth-state.json");
} finally {
  await browser.close();
}
