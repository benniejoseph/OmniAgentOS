import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hasOpenAIKey } from "@/lib/config";
import { embedGeminiTexts, searchWithGemini, transcribeGoogleAudio } from "@/lib/google/ai";
import { selectAgentModel } from "@/lib/models/deployment-route";
import { modelTargets } from "@/lib/models/registry";
import { externalEmbeddingProvider } from "@/lib/rag/retrieval-embedding";

const fetchMock = vi.fn();

function reply(body: unknown) {
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}

function answer(content: unknown[]) {
  return reply({ id: "i1", status: "completed", steps: [{ type: "model_output", content }] });
}

beforeEach(() => {
  vi.stubEnv("OMNIAGENT_AI_PROVIDER", "google");
  vi.stubEnv("GEMINI_API_KEY", "gemini-test-key");
  vi.stubEnv("OPENAI_API_KEY", "openai-test-key");
  vi.stubEnv("ANTHROPIC_API_KEY", "");
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  fetchMock.mockReset();
});

describe("a Gemini-only deployment", () => {
  it("treats the OpenAI deployment key as absent", () => {
    expect(hasOpenAIKey()).toBe(false);
    expect(externalEmbeddingProvider()).toBe("google");
  });

  it("routes every agent turn to Gemini, whatever policy the agent names", () => {
    for (const modelPolicy of ["auto", "openai_fast", "openai_reasoning", "anthropic_fast"] as const) {
      expect(selectAgentModel({ message: "hello", modelPolicy })).toMatchObject({ provider: "google" });
    }
    expect(selectAgentModel({ message: "debug this migration" })).toMatchObject({
      provider: "google",
      model: "gemini-3.8-flash",
      tier: "reasoning",
    });
  });

  it("offers only Gemini for planning and tool use", () => {
    for (const feature of ["json_schema", "tools"] as const) {
      const targets = modelTargets({ tier: "reasoning", feature, allowCrossProviderFallback: true });
      expect(targets.map((item) => item.target.provider)).toEqual(["google"]);
    }
  });

  it("embeds in batches and returns unit vectors", async () => {
    fetchMock.mockImplementation(async (_url, init) => {
      const { requests } = JSON.parse(String(init.body)) as { requests: unknown[] };
      return reply({ embeddings: requests.map(() => ({ values: [3, 4] })) });
    });

    const vectors = await embedGeminiTexts({
      input: Array.from({ length: 101 }, (_, index) => `text ${index}`),
      model: "gemini-embedding-2",
      dimensions: 2,
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(vectors).toHaveLength(101);
    expect(vectors[0]).toEqual([0.6, 0.8]);
  });

  it("keeps the source links of a grounded search", async () => {
    fetchMock.mockResolvedValue(answer([{
      type: "text",
      text: "An answer.",
      annotations: [{ type: "url_citation", url: "https://example.com/a", title: "example.com" }],
    }]));

    await expect(searchWithGemini({ prompt: "q", instructions: "i", model: "gemini-3.5-flash-lite" }))
      .resolves.toMatchObject({ text: "An answer.", citations: [{ url: "https://example.com/a" }] });
  });

  it("transcribes a recording with its speakers", async () => {
    fetchMock.mockResolvedValue(answer([{
      type: "text",
      text: JSON.stringify({ segments: [{ startSeconds: 0, endSeconds: 1.5, speaker: "Speaker 1", text: "Hi." }] }),
    }]));

    await expect(transcribeGoogleAudio({
      audio: new File([new Uint8Array([1])], "a.webm", { type: "audio/webm" }),
      model: "gemini-3.5-flash-lite",
    })).resolves.toMatchObject({
      text: "Hi.",
      durationMs: 1500,
      segments: [{ speaker: "Speaker 1", endMilliseconds: 1500 }],
    });
  });
});
