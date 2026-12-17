export const EMBEDDING_MODEL = "@cf/baai/bge-m3";
export const EMBEDDING_DIMENSIONS = 1024;

export interface AiBinding {
  run(model: string, inputs: { text: string[] }): Promise<{ data?: number[][] }>;
}

export interface Embedder {
  embedBatch(texts: string[]): Promise<number[][]>;
  embedOne(text: string): Promise<number[]>;
}

export function assertValidVector(vec: unknown, label = "embedding"): asserts vec is number[] {
  if (!Array.isArray(vec) || vec.length !== EMBEDDING_DIMENSIONS) {
    const actual = Array.isArray(vec) ? vec.length : typeof vec;
    throw new Error(
      `Invalid ${label}: expected ${EMBEDDING_DIMENSIONS} dimensions from ${EMBEDDING_MODEL}, got ${actual}.`
    );
  }
  for (let i = 0; i < vec.length; i++) {
    if (typeof vec[i] !== "number" || !Number.isFinite(vec[i])) {
      throw new Error(`Invalid ${label}: non-finite number at index ${i}.`);
    }
  }
}

export function formatPgVector(vec: number[]): string {
  assertValidVector(vec);
  return `[${vec.join(",")}]`;
}

/**
 * Deterministic 1024-dim bag-of-ngrams + word-stem hash embedder for offline
 * unit tests and CI (when remoteBindings: false or USE_TEST_EMBEDDER=true).
 */
export function deterministicTestEmbed(text: string): number[] {
  const vec = new Float64Array(EMBEDDING_DIMENSIONS);
  const normalized = text
    .toLowerCase()
    .replace(/[^a-z0-9%\s-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!normalized) {
    vec[0] = 1;
    return Array.from(vec);
  }

  const tokens = normalized.split(" ");
  const features: string[] = [];
  for (const tok of tokens) {
    if (tok.length < 2) continue;
    features.push(`w:${tok}`);
    if (tok.length >= 4) {
      features.push(`s:${tok.slice(0, 4)}`);
    }
    for (let i = 0; i <= tok.length - 3; i++) {
      features.push(`c:${tok.slice(i, i + 3)}`);
    }
  }
  for (let i = 0; i < tokens.length - 1; i++) {
    features.push(`b:${tokens[i]}_${tokens[i + 1]}`);
  }

  for (const feat of features) {
    let h1 = 2166136261;
    let h2 = 16777619;
    for (let i = 0; i < feat.length; i++) {
      const code = feat.charCodeAt(i);
      h1 ^= code;
      h1 = Math.imul(h1, 16777619);
      h2 ^= code + 31;
      h2 = Math.imul(h2, 2166136261);
    }
    const idx = (h1 >>> 0) % EMBEDDING_DIMENSIONS;
    const sign = (h2 & 1) === 0 ? 1 : -1;
    vec[idx] += sign;
  }

  let norm = 0;
  for (let i = 0; i < EMBEDDING_DIMENSIONS; i++) {
    norm += vec[i] * vec[i];
  }
  norm = Math.sqrt(norm) || 1;
  const out = new Array<number>(EMBEDDING_DIMENSIONS);
  for (let i = 0; i < EMBEDDING_DIMENSIONS; i++) {
    out[i] = Number((vec[i] / norm).toFixed(6));
  }
  return out;
}

export function createTestEmbedder(): Embedder {
  return {
    async embedBatch(texts: string[]): Promise<number[][]> {
      return texts.map((t) => {
        const vec = deterministicTestEmbed(t);
        assertValidVector(vec);
        return vec;
      });
    },
    async embedOne(text: string): Promise<number[]> {
      const vec = deterministicTestEmbed(text);
      assertValidVector(vec);
      return vec;
    },
  };
}

export function createWorkersAiEmbedder(ai: AiBinding): Embedder {
  return {
    async embedBatch(texts: string[]): Promise<number[][]> {
      if (texts.length === 0) return [];
      const response = await ai.run(EMBEDDING_MODEL, { text: texts });
      if (!response?.data || response.data.length !== texts.length) {
        throw new Error(
          `Workers AI ${EMBEDDING_MODEL} returned ${response?.data?.length ?? 0} vectors for ${texts.length} inputs.`
        );
      }
      for (const vec of response.data) {
        assertValidVector(vec);
      }
      return response.data;
    },
    async embedOne(text: string): Promise<number[]> {
      const [vec] = await this.embedBatch([text]);
      assertValidVector(vec);
      return vec;
    },
  };
}

export function resolveEmbedder(env: {
  AI?: AiBinding;
  USE_TEST_EMBEDDER?: string;
}): Embedder {
  if (env.USE_TEST_EMBEDDER === "true" || env.USE_TEST_EMBEDDER === "1") {
    return createTestEmbedder();
  }
  if (!env.AI) {
    throw new Error("Workers AI binding (env.AI) is not configured.");
  }
  return createWorkersAiEmbedder(env.AI);
}