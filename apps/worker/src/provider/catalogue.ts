import { DEFAULT_MODEL, PINNED_GROK_VERSION, type NativeMode } from "./types.js";

export const CATALOGUE_REVISION = 1;
export const VERIFIED_MODELS = ["grok-4.7", "grok-4.6"] as const;
export const VERIFIED_MODES: NativeMode[] = ["agent", "plan"];
export const VERIFIED_SPEEDS = ["standard"] as const;

export type CatalogueModel = {
  id: string;
  included: boolean;
  speeds: string[];
  efforts: string[];
};

export type CapabilitySnapshot = {
  revision: number;
  source: string;
  providerVersion: string;
  defaultModel: string;
  defaultMode: NativeMode;
  defaultSpeed: string;
  models: CatalogueModel[];
  modes: Array<{ id: NativeMode; nativeId: string; kind: "native" }>;
  speedExposed: boolean;
  effortExposed: boolean;
  limitations: string[];
  schemaVersion: number;
};

export function pinnedCatalogue(): CapabilitySnapshot {
  return {
    revision: CATALOGUE_REVISION,
    source: "pinned-allowlist-steps-01-03",
    providerVersion: PINNED_GROK_VERSION,
    defaultModel: DEFAULT_MODEL,
    defaultMode: "agent",
    defaultSpeed: "standard",
    models: VERIFIED_MODELS.map((id) => ({ id, included: true, speeds: ["standard"], efforts: [] })),
    modes: [
      { id: "agent", nativeId: "default", kind: "native" },
      { id: "plan", nativeId: "plan", kind: "native" },
    ],
    speedExposed: false,
    effortExposed: false,
    limitations: [
      "fast routing is disabled",
      "effort is not exposed by the installed runtime",
      "third-party models are not offered",
      "fixture is test-only and is not a production model",
    ],
    schemaVersion: 1,
  };
}

export function validateLocalSelection(input: {
  model?: unknown;
  mode?: unknown;
  speed?: unknown;
  effort?: unknown;
  catalogueRevision?: unknown;
  allowFixture?: boolean;
}): { model: string; mode: NativeMode; speed: string } {
  const catalogue = pinnedCatalogue();
  if (typeof input.catalogueRevision === "number" && input.catalogueRevision !== catalogue.revision) {
    throw new Error("stale_catalogue");
  }
  const model = typeof input.model === "string" && input.model !== "" ? input.model : catalogue.defaultModel;
  const allowed = input.allowFixture ? [...VERIFIED_MODELS, "fixture"] : [...VERIFIED_MODELS];
  if (!allowed.includes(model as (typeof allowed)[number])) {
    throw new Error("unsupported_capability");
  }
  if (input.mode !== undefined && input.mode !== "plan" && input.mode !== "agent") {
    throw new Error("unsupported_capability");
  }
  const mode: NativeMode = input.mode === "plan" ? "plan" : "agent";
  const speed = typeof input.speed === "string" && input.speed !== "" ? input.speed : "standard";
  if (speed !== "standard") {
    throw new Error("unsupported_capability");
  }
  if (typeof input.effort === "string" && input.effort.trim() !== "") {
    throw new Error("unsupported_capability");
  }
  return { model, mode, speed };
}
