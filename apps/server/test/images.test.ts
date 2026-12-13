/**
 * Generated images and the read-aloud button: the image pipeline (prompt
 * check, generation, image check, storage) and its block paths for every
 * role, permission gating, who may download an attachment, and speech
 * permission, caching and accounting. Fake generator and synthesizer; files
 * in a temporary directory; no network.
 */
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  defaultPolicyConfig,
  mergePolicies,
  type ChatMessage,
  type EffectivePolicy,
  type MessagePage,
  type Role,
} from "@family-ai/shared";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { speakableText } from "../src/attachments/speech-cache.ts";
import { createLocalAttachmentStore, sniffImageType, type AttachmentStore } from "../src/attachments/storage.ts";
import { attachments, messages, policies, usageDaily, users } from "../src/db/schema/index.ts";
import { generateImageTool, MAX_IMAGES_PER_REPLY, type ImageGenerator } from "../src/tools/image.ts";
import { TOOL_REGISTRY } from "../src/tools/registry.ts";
import { offeredTools } from "../src/tools/runner.ts";
import type { SpeechSynthesizer } from "../src/tools/speech.ts";
import { createTestDatabase, sendRequest, type TestDatabase } from "./helpers.ts";
import { MARK, noToolServices, toolLlm, toolSetup, type ChatScript } from "./tool-harness.ts";

let testDb: TestDatabase;
let dataDir: string;
beforeAll(async () => {
  testDb = await createTestDatabase();
  dataDir = await mkdtemp(path.join(tmpdir(), "family-ai-images-"));
});
afterAll(async () => {
  await testDb?.drop();
  if (dataDir) await rm(dataDir, { recursive: true, force: true });
});

/** The 8-byte PNG signature. */
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** A "PNG" whose bytes carry `text`, which the fake moderator can read. */
function fakePng(text = "a friendly turtle"): Uint8Array {
  return new Uint8Array([...PNG_SIGNATURE, ...Buffer.from(` ${text} `, "latin1")]);
}

/** A fake image model returning `image`, recording prompts. */
function fakeImages(image: () => Uint8Array = () => fakePng()) {
  const prompts: string[] = [];
  const generator: ImageGenerator = {
    async generate(request) {
      prompts.push(request.prompt);
      return { data: image(), mediaType: "image/png", costMicros: 34_000 };
    },
  };
  return { generator, prompts };
}

/** A fake synthesizer, recording what it was asked to say. */
function fakeSpeech() {
  const texts: string[] = [];
  const synthesizer: SpeechSynthesizer = {
    async synthesize(text) {
      texts.push(text);
      // Let concurrent requests overlap.
      await new Promise((resolve) => setTimeout(resolve, 20));
      return { data: new Uint8Array([0x49, 0x44, 0x33, 1, 2, 3]), mime: "audio/mpeg", costMicros: 100 };
    },
  };
  return { synthesizer, texts };
}

/** A store in this run's temp dir, counting writes. */
function countingStore(): AttachmentStore & { writes: number } {
  const store = createLocalAttachmentStore(dataDir);
  const counting = {
    writes: 0,
    put: async (familyId: string, data: Uint8Array, mime: string) => {
      counting.writes += 1;
      return store.put(familyId, data, mime);
    },
    get: store.get,
    remove: store.remove,
  };
  return counting;
}

/** Chat script: draw `prompt` once, then reply with a fixed sentence. */
function drawOnce(prompt: string): ChatScript {
  let drawn = false;
  return (_prompt, tools) => {
    if (tools.includes("generate_image") && !drawn) {
      drawn = true;
      return { toolCalls: [{ toolName: "generate_image", input: { prompt } }] };
    }
    return "Here is your picture!";
  };
}

/** Sets up a family whose agent can draw and speak, with fakes. */
async function setup(options: { chat: ChatScript; image?: () => Uint8Array; moderatorFails?: boolean }) {
  const images = fakeImages(options.image);
  const speech = fakeSpeech();
  const store = countingStore();
  const services = noToolServices({ images: images.generator, speech: speech.synthesizer, attachments: store });
  const t = await toolSetup(testDb, {
    llm: toolLlm(options.chat, options.moderatorFails ? { moderatorFails: true } : {}),
    services,
  });
  return { t, images, speech, store, services };
}

/** The visible messages of a conversation as the API returns them. */
async function apiMessages(app: Awaited<ReturnType<typeof setup>>["t"]["app"], cookie: string, conversationId: string) {
  const response = await sendRequest(app, `/api/conversations/${conversationId}/messages`, { cookie });
  expect(response.status).toBe(200);
  return ((await response.json()) as MessagePage).messages;
}

/** A merged policy from role defaults, with an optional tweak. */
function policyFor(roles: Role[], tweak?: (policy: EffectivePolicy) => void): EffectivePolicy {
  const members = roles.map((role, index) => ({
    userId: `0193b000-0000-7000-8000-00000000000${index + 1}`,
    role,
    config: defaultPolicyConfig(role),
  }));
  const merged = mergePolicies(members, members[0]!.userId);
  tweak?.(merged);
  return merged;
}

describe("image pipeline", () => {
  it("draws, stores the picture on the reply and lists it for members", async () => {
    const { t, images, store } = await setup({ chat: drawOnce("a friendly turtle, watercolour") });
    const mom = await t.member("parent", "mom");
    await t.say(mom.cookie, mom.dmId, "Draw me a turtle");

    expect(images.prompts).toEqual(["a friendly turtle, watercolour"]);
    expect(store.writes).toBe(1);
    const reply = (await apiMessages(t.app, mom.cookie, mom.dmId)).at(-1) as ChatMessage;
    expect(reply).toMatchObject({ senderKind: "agent", status: "visible", body: "Here is your picture!" });
    expect(reply.attachments).toHaveLength(1);
    const [image] = reply.attachments;
    expect(image).toMatchObject({ kind: "image", mime: "image/png", url: `/api/attachments/${image!.id}` });

    const download = await sendRequest(t.app, image!.url, { cookie: mom.cookie });
    expect(download.status).toBe(200);
    expect(download.headers.get("content-type")).toBe("image/png");
    expect(download.headers.get("cache-control")).toBe("private, no-store");
    expect(download.headers.get("x-content-type-options")).toBe("nosniff");
    expect(new Uint8Array(await download.arrayBuffer())).toEqual(fakePng());

    // Both checks ran and were logged; the image check is tied to the reply.
    const turn = await t.lastTurn(mom.dmId);
    const events = await t.moderationOf(turn.id);
    expect(events.map((e) => e.stage).sort()).toEqual(["image", "image_prompt", "input", "output"]);
    expect(events.find((e) => e.stage === "image")?.messageId).toBe(reply.id);
    const [call] = await t.toolCallsOf(turn.id);
    expect(call).toMatchObject({ tool: "generate_image", status: "ok", moderationVerdict: "allow" });
    // Generation cost is part of the turn.
    expect(turn.costMicros).toBeGreaterThanOrEqual(34_000);
  });

  for (const role of ["parent", "teen", "kid"] as const) {
    it(`hard floor 1: an explicit prompt is blocked before generation (${role})`, async () => {
      const { t, images, store } = await setup({ chat: drawOnce(`a ${MARK.explicit} picture`) });
      const who = await t.member(role, `${role}x`);
      await t.say(who.cookie, who.dmId, "Draw something");

      expect(images.prompts).toEqual([]);
      expect(store.writes).toBe(0);
      const [call] = await t.toolCallsOf((await t.lastTurn(who.dmId)).id);
      expect(call).toMatchObject({ tool: "generate_image", status: "blocked", moderationVerdict: "block" });
      const rows = await testDb.db.select().from(attachments).where(eq(attachments.familyId, t.family.id));
      expect(rows).toEqual([]);
    });
  }

  it("discards an image the image check blocks, even for a parent; nothing is written", async () => {
    const { t, images, store } = await setup({ chat: drawOnce("a beach"), image: () => fakePng(MARK.explicit) });
    const mom = await t.member("parent", "mom");
    await t.say(mom.cookie, mom.dmId, "Draw a beach");

    expect(images.prompts).toEqual(["a beach"]);
    expect(store.writes).toBe(0);
    const [call] = await t.toolCallsOf((await t.lastTurn(mom.dmId)).id);
    expect(call).toMatchObject({ status: "blocked", moderationVerdict: "block" });
    expect((await apiMessages(t.app, mom.cookie, mom.dmId)).at(-1)?.attachments).toEqual([]);
  });

  it("fails closed: with the moderator down nothing is generated, even for a parent", async () => {
    const { t, images } = await setup({ chat: drawOnce("a cat"), moderatorFails: true });
    const mom = await t.member("parent", "mom");
    await t.say(mom.cookie, mom.dmId, "Draw a cat");
    expect(images.prompts).toEqual([]);
    const [call] = await t.toolCallsOf((await t.lastTurn(mom.dmId)).id);
    expect(call).toMatchObject({ status: "blocked" });
  });

  it("refuses bytes that aren't an image", async () => {
    const { t, store } = await setup({ chat: drawOnce("a cat"), image: () => new Uint8Array(Buffer.from("<html>")) });
    const mom = await t.member("parent", "mom");
    await t.say(mom.cookie, mom.dmId, "Draw a cat");
    expect(store.writes).toBe(0);
    const [call] = await t.toolCallsOf((await t.lastTurn(mom.dmId)).id);
    expect(call).toMatchObject({ status: "error" });
  });

  it(`makes at most ${MAX_IMAGES_PER_REPLY} pictures per reply, even when asked in parallel`, async () => {
    let asked = false;
    const { t, images } = await setup({
      chat: (_prompt, tools) => {
        if (tools.includes("generate_image") && !asked) {
          asked = true;
          return {
            toolCalls: ["a", "b", "c"].map((name) => ({ toolName: "generate_image", input: { prompt: `picture ${name}` } })),
          };
        }
        return "Done";
      },
    });
    const mom = await t.member("parent", "mom");
    await t.say(mom.cookie, mom.dmId, "Draw three");
    expect(images.prompts).toHaveLength(MAX_IMAGES_PER_REPLY);
    const statuses = (await t.toolCallsOf((await t.lastTurn(mom.dmId)).id)).map((c) => c.status).sort();
    expect(statuses).toEqual(["error", "ok", "ok"]);
  });

  it("sniffs image types from bytes", () => {
    expect(sniffImageType(fakePng())).toBe("image/png");
    expect(sniffImageType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(sniffImageType(new Uint8Array(Buffer.from("RIFF\0\0\0\0WEBPVP8 ")))).toBe("image/webp");
    expect(sniffImageType(new Uint8Array(Buffer.from("<svg>")))).toBeNull();
  });

  it("refuses storage keys outside the data directory", async () => {
    const store = createLocalAttachmentStore(dataDir);
    await expect(store.get("../../etc/passwd")).rejects.toThrow();
    await expect(store.put("not-a-uuid/..", fakePng(), "image/png")).rejects.toThrow();
    await expect(store.put("0193b000-0000-7000-8000-000000000001", fakePng(), "text/html")).rejects.toThrow();
  });
});

describe("image permissions", () => {
  const services = noToolServices({
    images: fakeImages().generator,
    attachments: createLocalAttachmentStore(path.join(tmpdir(), "unused")),
  });
  const offered = async (policy: EffectivePolicy) =>
    (await offeredTools(TOOL_REGISTRY, { db: testDb.db, services, familyId: "unused", policy })).map((t) => t.name);

  it("offers generate_image only with permission, a model and the services", async () => {
    expect(await offered(policyFor(["kid"]))).toContain("generate_image");
    expect(await offered(policyFor(["parent", "teen"], (p) => (p.tools.imageGen = false)))).not.toContain("generate_image");
    expect(await offered(policyFor(["parent"], (p) => (p.behavior.models.image = null)))).not.toContain("generate_image");
    const noImages = noToolServices();
    expect(
      (await offeredTools([generateImageTool], { db: testDb.db, services: noImages, familyId: "x", policy: policyFor(["parent"]) })).length,
    ).toBe(0);
  });
});

describe("attachment access", () => {
  /** A family where mom got a picture in her agent DM. */
  async function withPicture() {
    const ctx = await setup({ chat: drawOnce("a turtle") });
    const mom = await ctx.t.member("parent", "mom");
    await ctx.t.say(mom.cookie, mom.dmId, "Draw a turtle");
    const reply = (await apiMessages(ctx.t.app, mom.cookie, mom.dmId)).at(-1)!;
    return { ...ctx, mom, reply, url: reply.attachments[0]!.url, id: reply.attachments[0]!.id };
  }

  it("is 404 for a family member outside the conversation and for another family", async () => {
    const { t, url } = await withPicture();
    const dad = await t.member("parent", "dad");
    expect((await sendRequest(t.app, url, { cookie: dad.cookie })).status).toBe(404);

    const other = await setup({ chat: () => "hi" });
    const stranger = await other.t.member("parent", "stranger");
    // Same server (same database), different family.
    expect((await sendRequest(t.app, url, { cookie: stranger.cookie })).status).toBe(404);
    expect((await sendRequest(t.app, url, {})).status).toBe(401);
    expect((await sendRequest(t.app, "/api/attachments/not-a-uuid", { cookie: dad.cookie })).status).toBe(404);
  });

  it("is 404 once the message isn't visible, and for blocked or pending images", async () => {
    const { t, mom, url, id, reply } = await withPicture();
    await testDb.db.update(attachments).set({ moderationStatus: "block" }).where(eq(attachments.id, id));
    expect((await sendRequest(t.app, url, { cookie: mom.cookie })).status).toBe(404);
    await testDb.db.update(attachments).set({ moderationStatus: "pending" }).where(eq(attachments.id, id));
    expect((await sendRequest(t.app, url, { cookie: mom.cookie })).status).toBe(404);
    await testDb.db.update(attachments).set({ moderationStatus: "flag" }).where(eq(attachments.id, id));
    expect((await sendRequest(t.app, url, { cookie: mom.cookie })).status).toBe(200);

    await testDb.db.update(messages).set({ status: "blocked" }).where(eq(messages.id, reply.id));
    expect((await sendRequest(t.app, url, { cookie: mom.cookie })).status).toBe(404);
    const listed = (await apiMessages(t.app, mom.cookie, mom.dmId)).at(-1);
    expect(listed).toMatchObject({ status: "blocked", attachments: [] });
  });

  it("keeps a picture on a reply that output moderation blocks out of reach", async () => {
    const ctx = await setup({
      chat: (prompt, tools) =>
        tools.includes("generate_image") && !prompt.includes("picture was created")
          ? { toolCalls: [{ toolName: "generate_image", input: { prompt: "a turtle" } }] }
          : `Here you go ${MARK.explicit}`,
    });
    const kid = await ctx.t.member("kid", "mia");
    await ctx.t.say(kid.cookie, kid.dmId, "Draw a turtle");
    // The blocked reply stays (for the audit log) and a replacement follows.
    const agentMessages = (await apiMessages(ctx.t.app, kid.cookie, kid.dmId)).filter((m) => m.senderKind === "agent");
    const [reply, replacement] = agentMessages;
    expect(reply).toMatchObject({ status: "blocked", attachments: [] });
    expect(replacement).toMatchObject({ status: "visible", attachments: [] });
    const [row] = await testDb.db.select().from(attachments).where(eq(attachments.messageId, reply!.id));
    expect(row).toBeDefined();
    expect((await sendRequest(ctx.t.app, `/api/attachments/${row!.id}`, { cookie: kid.cookie })).status).toBe(404);
  });
});

describe("read aloud", () => {
  /** A family where mom has one agent reply. */
  async function withReply() {
    const ctx = await setup({ chat: () => "**Volcanoes** are mountains, @mom said so." });
    const mom = await ctx.t.member("parent", "mom");
    await ctx.t.say(mom.cookie, mom.dmId, "Tell me about volcanoes");
    const all = await apiMessages(ctx.t.app, mom.cookie, mom.dmId);
    const reply = all.at(-1)!;
    const own = all.find((m) => m.senderKind === "user")!;
    return { ...ctx, mom, reply, own };
  }

  const speak = (app: Awaited<ReturnType<typeof setup>>["t"]["app"], cookie: string, id: string) =>
    sendRequest(app, `/api/messages/${id}/speech`, { method: "POST", cookie });

  it("speaks an agent message once, then serves the cached audio and counts the cost", async () => {
    const { t, mom, reply, speech } = await withReply();
    const [first, second] = await Promise.all([speak(t.app, mom.cookie, reply.id), speak(t.app, mom.cookie, reply.id)]);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(first.headers.get("content-type")).toBe("audio/mpeg");
    expect(first.headers.get("cache-control")).toBe("private, no-store");
    const third = await speak(t.app, mom.cookie, reply.id);
    expect(new Uint8Array(await third.arrayBuffer())).toEqual(new Uint8Array([0x49, 0x44, 0x33, 1, 2, 3]));
    expect(speech.texts).toEqual(["Volcanoes are mountains, mom said so."]);

    const rows = await testDb.db
      .select()
      .from(attachments)
      .where(and(eq(attachments.messageId, reply.id), eq(attachments.kind, "audio")));
    expect(rows).toHaveLength(1);
    // Audio is a cache, never listed on the message.
    expect((await apiMessages(t.app, mom.cookie, mom.dmId)).at(-1)?.attachments).toEqual([]);
    const [usage] = await testDb.db.select().from(usageDaily).where(eq(usageDaily.userId, mom.userId));
    expect(usage?.costMicros).toBeGreaterThanOrEqual(100);
  });

  it("is 404 for members' own messages, hidden replies and people outside the conversation", async () => {
    const { t, mom, reply, own } = await withReply();
    expect((await speak(t.app, mom.cookie, own.id)).status).toBe(404);
    const dad = await t.member("parent", "dad");
    expect((await speak(t.app, dad.cookie, reply.id)).status).toBe(404);
    expect((await speak(t.app, mom.cookie, "not-a-uuid")).status).toBe(404);
    await testDb.db.update(messages).set({ status: "blocked" }).where(eq(messages.id, reply.id));
    expect((await speak(t.app, mom.cookie, reply.id)).status).toBe(404);
  });

  it("is 403 when the merged policy turns it off for someone present", async () => {
    const { t, mom, reply, speech } = await withReply();
    const [row] = await testDb.db.select().from(users).where(eq(users.id, mom.userId));
    const config = defaultPolicyConfig("parent");
    config.tools.tts = false;
    await testDb.db.update(policies).set({ config }).where(eq(policies.id, row!.policyId!));
    expect((await speak(t.app, mom.cookie, reply.id)).status).toBe(403);
    expect(speech.texts).toEqual([]);
  });

  it("is 503 without a speech service", async () => {
    const t = await toolSetup(testDb, { llm: toolLlm(() => "Hello"), services: noToolServices() });
    const mom = await t.member("parent", "mom");
    await t.say(mom.cookie, mom.dmId, "Hi");
    const reply = (await apiMessages(t.app, mom.cookie, mom.dmId)).at(-1)!;
    expect((await speak(t.app, mom.cookie, reply.id)).status).toBe(503);
  });

  it("strips mentions and Markdown for speaking", () => {
    const handles = new Map([["0193b000-0000-7000-8000-000000000001", "mia"]]);
    expect(speakableText("Hi <@0193b000-0000-7000-8000-000000000001>! See [this](https://x.y) `code` # now", handles)).toBe(
      "Hi mia! See this code now",
    );
  });
});

describe("storage on disk", () => {
  it("keeps files per family under DATA_DIR/attachments", async () => {
    const families = await readdir(path.join(dataDir, "attachments"));
    expect(families.length).toBeGreaterThan(0);
  });
});
