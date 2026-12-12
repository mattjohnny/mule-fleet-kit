// Run by test/notices.test.js under --unhandled-rejections=strict, so any
// promise the notice client leaves rejected and unwatched ends this process
// with a non-zero status. Each fetch here misbehaves in a way real fetch does
// not: it ignores the abort signal, and its body's cancel rejects.
import { createNoticeClient } from "../../dist/index.js";

const NOTICE = {
  audience: "directors",
  kind: "operations.signoff-waiting",
  text: "Burlington's close is waiting.",
  idempotencyKey: "strict-rejections:1",
};

/** A 202 whose body sends a little, never ends, and refuses to be cancelled. */
function stubbornResponse() {
  return new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"status":"queued"'));
    },
    pull() {
      return new Promise(() => {});
    },
    cancel() {
      return Promise.reject(new Error("cancel refused"));
    },
  }), { status: 202, headers: { "content-type": "application/json" } });
}

const send = (fetch) => createNoticeClient({ url: "http://127.0.0.1:9", key: "strict-test-key", timeoutMs: 50, fetch }).send(NOTICE);

const results = {
  ignoresSignalThenRejects: await send(() => new Promise((_resolve, reject) => {
    setTimeout(() => reject(new TypeError("fetch failed late")), 150);
  })),
  bodyCancelRejects: await send(async () => stubbornResponse()),
  lateAnswerCancelRejects: await send(() => new Promise((resolve) => {
    setTimeout(() => resolve(stubbornResponse()), 150);
  })),
};

// Long enough for every late rejection above to have happened.
await new Promise((resolve) => setTimeout(resolve, 400));
console.log(JSON.stringify(results));
