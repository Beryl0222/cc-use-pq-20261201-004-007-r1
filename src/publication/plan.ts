import { conflict } from "../errors.js";
import { compare, fields, id, sha256, fingerprint } from "../input.js";
import type { Taxonomy, Span } from "../editing/taxonomy.js";
import { TEXT_RULES } from "../language/text.js";
import type { Independence } from "../recording/independence.js";
import { formGroups, type Candidate } from "./groups.js";
import { summarizeGroup, type GroupSummary } from "./lineage.js";
import { packRows, type PayloadReceipt } from "./payload.js";
import { allocate, readPolicy, type Coverage, type Partition, type SplitPolicy } from "./split.js";

export const MAX_CANDIDATES = 500;
const SPLIT_RULES = "intent-coverage-v1";

export interface CorpusRow {
  itemId: string;
  revision: number;
  view: string;
  text: string;
  intent: string;
  spans: Span[];
  channel: string;
  batch: string;
  family: string;
  group: string;
  partition: Partition;
}

export interface ProvenanceEntry {
  itemId: string;
  revision: number;
  recording: string | null;
  transcription: string | null;
  transcriptionVersion: number | null;
  segments: string[];
  perspective: string | null;
}

export interface Manifest {
  format: 1;
  textRules: string;
  splitRules: string;
  policy: SplitPolicy;
  taxonomy: Taxonomy;
  groups: GroupSummary[];
  coverage: Coverage[];
  counts: { train: number; holdout: number };
  excluded: number;
  exactDuplicates: number;
  views: Record<string, { train: number; holdout: number }>;
  provenance: ProvenanceEntry[];
  independence: Independence | null;
  exports: Record<Partition, PayloadReceipt>;
  viewExports: Record<string, Record<Partition, PayloadReceipt>>;
}

export type Block = {
  code: "pending_review" | "conflicting_canonical" | "intent_coverage" | "candidate_limit";
  items: string[];
};

export interface PlanOptions {
  consumer?: string;
  independence?: Independence;
}

export interface Plan {
  fingerprint: string;
  manifest: Manifest;
  blocks: Block[];
  rows: CorpusRow[];
}

export function readIssue(value: unknown): {
  id: string;
  fingerprint: string;
  policy: SplitPolicy;
  consumer?: string;
} {
  const data = fields(value, ["id", "fingerprint", "policy"], ["consumer"]);
  return {
    id: id(data.id, "发行编号"),
    fingerprint: sha256(data.fingerprint, "预检摘要"),
    policy: readPolicy(data.policy),
    consumer: data.consumer === undefined ? undefined : id(data.consumer, "使用方编号"),
  };
}

function keepRepresentatives(groups: ReturnType<typeof formGroups>): Block[] {
  const blocks: Block[] = [];
  for (const group of groups) {
    const buckets = new Map<string, typeof group.included>();
    for (const candidate of group.included) {
      const item = candidate.question.id;
      const key = group.aliases.get(item) ?? item;
      const bucket = buckets.get(key) ?? [];
      bucket.push(candidate);
      buckets.set(key, bucket);
    }
    const distinct: typeof group.included = [];
    group.aliases.clear();
    for (const bucket of buckets.values()) {
      if (new Set(bucket.map((entry) => entry.decision.annotation.intent)).size > 1) {
        blocks.push({
          code: "conflicting_canonical",
          items: bucket.map((entry) => entry.question.id),
        });
        distinct.push(...bucket);
        continue;
      }
      const [representative, ...alternatives] = bucket;
      distinct.push(representative!);
      for (const entry of alternatives) {
        group.aliases.set(entry.question.id, representative!.question.id);
      }
    }
    group.included = distinct;
  }
  return blocks;
}

export function createPlan(
  taxonomy: Taxonomy,
  policy: SplitPolicy,
  candidates: readonly Candidate[],
  options: PlanOptions = {},
): Plan {
  const blocks: Block[] = [];
  const overLimit = candidates.length > MAX_CANDIDATES;
  if (overLimit) {
    blocks.push({ code: "candidate_limit", items: [] });
  }
  const eligible = overLimit ? [] : candidates;
  const pending = eligible.filter((candidate) => !candidate.decision).map((candidate) => candidate.question.id);
  if (pending.length > 0) {
    blocks.push({ code: "pending_review", items: pending.sort(compare) });
  }
  const groups = formGroups(eligible);
  blocks.push(...keepRepresentatives(groups));
  const allocation = allocate(groups, taxonomy.intents.map((intent) => intent.id), policy);
  if (!overLimit && allocation.deficient.length > 0) {
    blocks.push({ code: "intent_coverage", items: allocation.deficient });
  }
  const rows: CorpusRow[] = [];
  const provenance: ProvenanceEntry[] = [];
  const views: Record<string, { train: number; holdout: number }> = {};
  const summaries = groups.map((group) => {
    const partition = allocation.partitions.get(group.id) ?? null;
    if (partition) {
      for (const { question, revision, decision } of group.included) {
        // One exported row per textual view. A source transcribed as visitor
        // turns and as one verified question yields two rows over the same span.
        const sourceViews = revision.source ? [revision.source.perspective] : [""];
        const seen = new Set<string>();
        for (const view of sourceViews) {
          if (seen.has(view)) {
            continue;
          }
          seen.add(view);
          rows.push({
            itemId: question.id,
            revision: revision.number,
            view,
            text: revision.text,
            intent: decision.annotation.intent,
            spans: decision.annotation.spans,
            channel: question.channel,
            batch: question.batch,
            family: question.family,
            group: group.id,
            partition,
          });
          views[view] ??= { train: 0, holdout: 0 };
          views[view]![partition] += 1;
        }
        provenance.push({
          itemId: question.id,
          revision: revision.number,
          recording: revision.source?.recording ?? null,
          transcription: revision.source?.transcription ?? null,
          transcriptionVersion: revision.source?.version ?? null,
          segments: revision.source?.segments ?? [],
          perspective: revision.source?.perspective ?? null,
        });
      }
    }
    return summarizeGroup(group, partition);
  });
  rows.sort((a, b) => compare(a.itemId, b.itemId) || compare(a.view, b.view));
  provenance.sort((a, b) => compare(a.itemId, b.itemId));
  const manifest: Manifest = {
    format: 1,
    textRules: TEXT_RULES,
    splitRules: SPLIT_RULES,
    policy,
    taxonomy,
    groups: summaries,
    coverage: allocation.coverage,
    counts: { train: allocation.trainCount, holdout: allocation.holdoutCount },
    excluded: eligible.filter((candidate) => candidate.decision?.annotation.outcome === "exclude").length,
    exactDuplicates: summaries.reduce((count, group) => count + group.duplicates.length, 0),
    views,
    provenance,
    independence: options.independence ?? null,
    exports: {
      train: packRows(rows.filter((row) => row.partition === "train")).receipt,
      holdout: packRows(rows.filter((row) => row.partition === "holdout")).receipt,
    },
    viewExports: Object.fromEntries(Object.keys(views).sort(compare).map((view) => {
      const subset = rows.filter((row) => row.view === view);
      return [view, {
        train: packRows(subset.filter((row) => row.partition === "train")).receipt,
        holdout: packRows(subset.filter((row) => row.partition === "holdout")).receipt,
      }];
    })),
  };
  return {
    fingerprint: fingerprint({
      manifest,
      rows,
      candidates: eligible.map(({ question, revision, decision }) => ({
        id: question.id, version: question.version, revision: revision.number,
        source: revision.source, decision: decision ?? null,
      })).sort((a, b) => compare(a.id, b.id)),
      blocks,
    }),
    manifest,
    blocks,
    rows,
  };
}

export function checkPlan(plan: Plan, observed: string): void {
  if (plan.fingerprint !== observed) {
    conflict("stale_plan", "预检后语料已变化，请重新预检", { fingerprint: plan.fingerprint });
  }
  if (plan.blocks.length) {
    conflict("release_blocked", "语料尚未达到发行条件", plan.blocks);
  }
}
