import type { Corpus } from "../storage/corpus.js";
import type { RevisionSource } from "../editing/question.js";
import type { Correspondence, TranscriptionVersion } from "./model.js";

export interface Claim {
  recording: string;
  transcription: string;
  version: number;
  segments: string[];
}

export interface PriorRow extends Claim {
  itemId: string;
  release: string;
}

function key(transcription: string, version: number, segment: string): string {
  return `${transcription}@${version}#${segment}`;
}

/**
 * Build the connective graph for one recording. Edges are:
 *  - the same segment id across versions of one transcription (a word or
 *    speaker correction does not reset identity);
 *  - any correspondence between transcriptions, verified or now doubtful.
 * Interval proximity alone is never an edge: it only nominates a candidate.
 */
function recordingGraph(
  versions: readonly TranscriptionVersion[],
  correspondences: readonly Correspondence[],
): Map<string, string> {
  const parent = new Map<string, string>();
  const find = (node: string): string => {
    if (!parent.has(node)) {
      parent.set(node, node);
      return node;
    }
    let root = node;
    while (parent.get(root) !== root) {
      root = parent.get(root)!;
    }
    let next = node;
    while (next !== root) {
      const up = parent.get(next)!;
      parent.set(next, root);
      next = up;
    }
    return root;
  };
  const join = (left: string, right: string) => {
    const a = find(left);
    const b = find(right);
    if (a !== b) {
      parent.set(a, b);
    }
  };
  for (const version of versions) {
    for (const segment of version.segments) {
      find(key(version.transcription, version.number, segment.id));
    }
    if (version.parent !== null) {
      const previous = versions.find((entry) =>
        entry.transcription === version.transcription && entry.number === version.parent);
      if (previous) {
        for (const segment of version.segments) {
          join(key(version.transcription, previous.number, segment.id),
            key(version.transcription, version.number, segment.id));
        }
      }
    }
  }
  for (const correspondence of correspondences) {
    // The requirement is that a currently doubtful correspondence is enough to
    // connect to old training, so verification status is deliberately ignored.
    for (const from of correspondence.from.segments) {
      for (const to of correspondence.to.segments) {
        join(key(correspondence.from.transcription, correspondence.from.version, from),
          key(correspondence.to.transcription, correspondence.to.version, to));
      }
    }
  }
  return parent;
}

export interface Linked {
  itemId: string;
  release: string;
  segment: string;
}

export interface Independence {
  consumer: string | null;
  priorReleases: string[];
  independent: string[];
  dependent: { itemId: string; linkedTo: Linked[] }[];
}

/**
 * A consumer that already claimed an older split cannot treat a new row as
 * proven-independent when a now-doubtful correspondence reaches the old
 * training. Renumbering the question, switching transcription branch, or
 * correcting a word does not by itself make the material new.
 */
export function analyzeIndependence(
  corpus: Corpus,
  consumerRule: string | null,
  rows: readonly { itemId: string; source: RevisionSource | null }[],
): Independence {
  if (!consumerRule) {
    return { consumer: null, priorReleases: [], independent: rows.map((row) => row.itemId), dependent: [] };
  }
  const priorReleases = corpus.consumerReleases(consumerRule);
  if (priorReleases.length === 0) {
    return { consumer: consumerRule, priorReleases, independent: rows.map((row) => row.itemId), dependent: [] };
  }
  const prior: PriorRow[] = [];
  for (const release of priorReleases) {
    for (const row of corpus.consumerTrainingProvenance(release, consumerRule)) {
      prior.push(row);
    }
  }
  const byRecording = new Map<string, PriorRow[]>();
  for (const entry of prior) {
    const list = byRecording.get(entry.recording) ?? [];
    list.push(entry);
    byRecording.set(entry.recording, list);
  }
  const independent: string[] = [];
  const dependent: Independence["dependent"] = [];
  for (const row of rows) {
    if (!row.source) {
      independent.push(row.itemId);
      continue;
    }
    const source = row.source;
    const candidates = byRecording.get(source.recording) ?? [];
    if (candidates.length === 0) {
      independent.push(row.itemId);
      continue;
    }
    const versions = corpus.allTranscriptionVersions(source.recording);
    const graph = recordingGraph(versions, corpus.correspondences(source.recording));
    const linkedTo: Linked[] = [];
    const roots = new Set(source.segments.map((segment) =>
      rootOf(graph, key(source.transcription, source.version, segment))));
    for (const entry of candidates) {
      const overlap = entry.segments.some((segment) =>
        roots.has(rootOf(graph, key(entry.transcription, entry.version, segment))));
      if (overlap) {
        linkedTo.push({ itemId: entry.itemId, release: entry.release, segment: entry.segments[0]! });
      }
    }
    if (linkedTo.length) {
      dependent.push({ itemId: row.itemId, linkedTo });
    } else {
      independent.push(row.itemId);
    }
  }
  return { consumer: consumerRule, priorReleases, independent, dependent };
}

function rootOf(graph: Map<string, string>, node: string): string {
  if (!graph.has(node)) {
    // A cited segment absent from the stored record cannot be proven new.
    return node;
  }
  let root = node;
  while (graph.get(root) !== root) {
    root = graph.get(root)!;
  }
  return root;
}
