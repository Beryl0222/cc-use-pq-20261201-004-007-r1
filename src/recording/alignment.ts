import { compare } from "../input.js";
import type {
  Correspondence, Relation, Segment, SegmentRef, Succession, TranscriptionVersion,
} from "./model.js";
import { intervalOverlap } from "./model.js";

export function versionKey(transcription: string, version: number): string {
  return `${transcription}@${version}`;
}

export function segmentsOf(version: TranscriptionVersion): Map<string, Segment> {
  return new Map(version.segments.map((segment) => [segment.id, segment]));
}

function findVersion(
  versions: readonly TranscriptionVersion[],
  transcription: string,
  version: number,
): TranscriptionVersion | undefined {
  return versions.find((entry) => entry.transcription === transcription && entry.number === version);
}

export function overlapSignal(left: Segment, right: Segment): { overlapMs: number; ratio: number } | null {
  const overlap = intervalOverlap(left, right);
  if (overlap === null || overlap <= 0) {
    return null;
  }
  const shorter = Math.min(left.end! - left.start!, right.end! - right.start!);
  return { overlapMs: overlap, ratio: shorter === 0 ? 0 : overlap / shorter };
}

export interface CandidatePair {
  from: string;
  to: string;
  fromText: string;
  toText: string;
  fromSpeaker: string | null;
  toSpeaker: string | null;
  basis: "same_id" | "interval" | "text";
  overlapMs: number | null;
  ratio: number | null;
  sameText: boolean;
}

/**
 * Close intervals and matching words only nominate candidates. Nothing here is
 * an attestation: an editor has to verify the concrete segment before any
 * evidence may be carried across the two readings.
 */
export function pairCandidates(from: TranscriptionVersion, to: TranscriptionVersion): CandidatePair[] {
  const pairs: CandidatePair[] = [];
  for (const left of from.segments) {
    for (const right of to.segments) {
      const signal = overlapSignal(left, right);
      const sameText = left.text === right.text;
      if (!signal && !sameText && left.id !== right.id) {
        continue;
      }
      const basis: CandidatePair["basis"] = left.id === right.id ? "same_id" : signal ? "interval" : "text";
      pairs.push({
        from: left.id,
        to: right.id,
        fromText: left.text,
        toText: right.text,
        fromSpeaker: left.speaker,
        toSpeaker: right.speaker,
        basis,
        overlapMs: signal?.overlapMs ?? null,
        ratio: signal?.ratio ?? null,
        sameText,
      });
    }
  }
  return pairs.sort((left, right) =>
    (right.ratio ?? 0) - (left.ratio ?? 0)
    || compare(left.from, right.from)
    || compare(left.to, right.to));
}

interface Edge {
  to: string;
  fromSegments: string[];
  toSegments: string[];
  relation: Relation;
  basis: "same_id" | "correspondence";
}

interface Reach {
  segments: string[];
  basis: "same_id" | "correspondence";
  relations: Relation[];
}

function versionIndex(versions: readonly TranscriptionVersion[]): Map<string, TranscriptionVersion> {
  return new Map(versions.map((version) => [versionKey(version.transcription, version.number), version]));
}

function edgesFor(
  versions: readonly TranscriptionVersion[],
  correspondences: readonly Correspondence[],
): Map<string, Edge[]> {
  const edges = new Map<string, Edge[]>();
  const add = (from: string, edge: Edge) => {
    const list = edges.get(from) ?? [];
    list.push(edge);
    edges.set(from, list);
  };
  for (const version of versions) {
    if (version.parent === null) {
      continue;
    }
    const parentKey = versionKey(version.transcription, version.parent);
    for (const segment of version.segments) {
      // A later draft of the same transcription keeps a segment's identity, even
      // when its words or speaker were corrected in that draft.
      add(parentKey, {
        to: versionKey(version.transcription, version.number),
        fromSegments: [segment.id],
        toSegments: [segment.id],
        relation: "same",
        basis: "same_id",
      });
    }
  }
  for (const correspondence of correspondences) {
    if (!correspondence.verified) {
      continue;
    }
    add(versionKey(correspondence.from.transcription, correspondence.from.version), {
      to: versionKey(correspondence.to.transcription, correspondence.to.version),
      fromSegments: correspondence.from.segments,
      toSegments: correspondence.to.segments,
      relation: correspondence.relation,
      basis: "correspondence",
    });
  }
  return edges;
}

/**
 * Follow only attested links: same-id lineage inside one transcription, and
 * verified correspondences between transcriptions. Unverified correspondences
 * deliberately never move evidence.
 */
export function reachSegments(
  versions: readonly TranscriptionVersion[],
  correspondences: readonly Correspondence[],
  from: { transcription: string; version: number; segments: string[] },
  to: { transcription: string; version: number },
): Reach[] {
  const index = versionIndex(versions);
  const edges = edgesFor(versions, correspondences);
  const start = versionKey(from.transcription, from.version);
  const target = versionKey(to.transcription, to.version);
  if (!index.has(start) || !index.has(target)) {
    return [];
  }
  const results: Reach[] = [];
  const seen = new Set<string>();
  const queue: { node: string; segments: string[]; basis: Reach["basis"]; relations: Relation[]; depth: number }[] = [
    { node: start, segments: from.segments, basis: "same_id", relations: [], depth: 0 },
  ];
  while (queue.length) {
    const current = queue.shift()!;
    if (current.node === target) {
      results.push({ segments: [...new Set(current.segments)].sort(compare), basis: current.basis, relations: current.relations });
      continue;
    }
    if (current.depth >= 8) {
      continue;
    }
    for (const edge of edges.get(current.node) ?? []) {
      if (!current.segments.some((segment) => edge.fromSegments.includes(segment))) {
        continue;
      }
      const token = `${edge.to}|${[...current.segments].sort(compare).join(",")}`;
      if (seen.has(token)) {
        continue;
      }
      seen.add(token);
      queue.push({
        node: edge.to,
        segments: edge.toSegments,
        basis: edge.basis === "correspondence" ? "correspondence" : current.basis,
        relations: [...current.relations, edge.relation],
        depth: current.depth + 1,
      });
    }
  }
  const unique = new Map<string, Reach>();
  for (const reach of results) {
    unique.set(reach.segments.join(","), reach);
  }
  return [...unique.values()];
}

export type SegmentStatus = "compatible" | "disputed" | "unresolved" | "resolved" | "missing";

export interface BranchAlternative {
  branch: string;
  segments: string[];
  text: string;
  speaker: string | null;
  basis: "mapping" | "correspondence" | "candidate" | "missing";
  relations: Relation[];
}

export interface SuccessionSegment {
  segment: string;
  base: { text: string; speaker: string | null };
  status: SegmentStatus;
  alternatives: BranchAlternative[];
  resolution: { branch: string; segments: string[]; note: string } | null;
}

export interface SimultaneousEvidence {
  segment: string;
  branches: { branch: string; segments: string[]; text: string; speaker: string | null }[];
}

export interface IncompatibleEvidence {
  segment: string;
  base: { text: string; speaker: string | null };
  branches: { branch: string; segments: string[]; text: string; speaker: string | null }[];
}

export interface SuccessionReport {
  recording: string;
  id: string;
  base: SegmentRef;
  branches: { transcription: string; version: number }[];
  segments: SuccessionSegment[];
  simultaneous: SimultaneousEvidence[];
  incompatible: IncompatibleEvidence[];
  disputed: string[];
  unresolved: string[];
  usable: { branch: string; segments: string[]; text: string }[];
}

function summarize(segments: readonly string[], index: Map<string, Segment>): {
  ids: string[];
  text: string;
  speaker: string | null;
} {
  const found = segments.flatMap((id) => {
    const segment = index.get(id);
    return segment ? [segment] : [];
  });
  const speakers = new Set(found.map((segment) => segment.speaker));
  const speaker = speakers.size === 1 && found.every((segment) => segment.speaker) ? found[0]!.speaker : null;
  return { ids: found.map((segment) => segment.id), text: found.map((segment) => segment.text).join(""), speaker };
}

function alternativeFor(
  base: { transcription: string; version: number; segment: string },
  branch: Succession["branches"][number],
  branchVersion: TranscriptionVersion | undefined,
  versions: readonly TranscriptionVersion[],
  correspondences: readonly Correspondence[],
): BranchAlternative {
  if (!branchVersion) {
    return { branch: branch.transcription, segments: [], text: "", speaker: null, basis: "missing", relations: [] };
  }
  const index = segmentsOf(branchVersion);
  const mapping = branch.mapping.find((entry) => entry.base === base.segment);
  if (mapping) {
    const summary = summarize(mapping.segments, index);
    return { branch: branch.transcription, ...summary, segments: summary.ids, basis: "mapping", relations: [] };
  }
  const reached = reachSegments(
    versions, correspondences,
    { transcription: base.transcription, version: base.version, segments: [base.segment] },
    { transcription: branch.transcription, version: branch.version },
  );
  if (reached.length) {
    const ids = [...new Set(reached.flatMap((reach) => reach.segments))].sort(compare);
    const summary = summarize(ids, index);
    return {
      branch: branch.transcription,
      ...summary,
      segments: summary.ids,
      basis: "correspondence",
      relations: [...new Set(reached.flatMap((reach) => reach.relations))].sort(compare),
    };
  }
  // Interval proximity only nominates candidates. Missing speakers or word times
  // keep every still-possible segment so an editor can verify to one concrete cut.
  const source = findVersion(versions, base.transcription, base.version)?.segments.find(
    (segment) => segment.id === base.segment,
  );
  let candidates = source
    ? branchVersion.segments.filter((segment) => overlapSignal(source, segment) !== null)
    : [];
  if (candidates.length === 0) {
    // With time or speaker missing, the interval cannot rule anything out: keep
    // every segment whose words match, or the whole branch when it has one cut.
    const wordMatches = source
      ? branchVersion.segments.filter((segment) => segment.text === source.text)
      : [];
    candidates = wordMatches.length ? wordMatches : (branchVersion.segments.length === 1 ? branchVersion.segments : []);
  }
  if (candidates.length) {
    const summary = summarize(candidates.map((segment) => segment.id), index);
    return { branch: branch.transcription, ...summary, segments: summary.ids, basis: "candidate", relations: [] };
  }
  return { branch: branch.transcription, segments: [], text: "", speaker: null, basis: "missing", relations: [] };
}

function sameReading(alternatives: readonly BranchAlternative[]): boolean {
  return alternatives.every((option) =>
    option.text === alternatives[0]!.text && option.speaker === alternatives[0]!.speaker);
}

/**
 * Compare two or more valid corrections of one base draft. Text or speaker
 * disagreement on the same base segment is a mutually incompatible judgment;
 * matching readings stand together. Verifying only the disputed spot leaves all
 * already-agreeing evidence usable.
 */
export function analyzeSuccession(
  succession: Succession,
  versions: readonly TranscriptionVersion[],
  correspondences: readonly Correspondence[],
): SuccessionReport {
  const baseVersion = findVersion(versions, succession.base.transcription, succession.base.version);
  const baseIndex = baseVersion ? segmentsOf(baseVersion) : new Map<string, Segment>();
  const branchVersions = new Map(succession.branches.map((branch) => [
    versionKey(branch.transcription, branch.version),
    findVersion(versions, branch.transcription, branch.version),
  ]));
  const resolutions = new Map(succession.resolutions.map((resolution) => [resolution.segment, resolution]));
  const segments: SuccessionSegment[] = [];
  for (const segmentId of succession.base.segments) {
    const source = baseIndex.get(segmentId);
    if (!source) {
      continue;
    }
    const alternatives = succession.branches.map((branch) => alternativeFor(
      { transcription: succession.base.transcription, version: succession.base.version, segment: segmentId },
      branch,
      branchVersions.get(versionKey(branch.transcription, branch.version)),
      versions,
      correspondences,
    ));
    const resolution = resolutions.get(segmentId) ?? null;
    const attested = alternatives.every((option) =>
      option.basis === "mapping" || option.basis === "correspondence");
    const speakerMissing = alternatives.some((option) => option.speaker === null);
    let status: SegmentStatus;
    if (resolution) {
      status = "resolved";
    } else if (alternatives.every((option) => option.basis === "missing")) {
      status = "missing";
    } else if (!attested || speakerMissing) {
      status = "unresolved";
    } else if (sameReading(alternatives)) {
      status = "compatible";
    } else {
      status = "disputed";
    }
    segments.push({
      segment: segmentId,
      base: { text: source.text, speaker: source.speaker },
      status,
      alternatives,
      resolution: resolution && { branch: resolution.branch, segments: resolution.segments, note: resolution.note },
    });
  }
  const simultaneous: SimultaneousEvidence[] = segments
    .filter((segment) => segment.status === "compatible")
    .map((segment) => ({
      segment: segment.segment,
      branches: segment.alternatives.map((option) => ({
        branch: option.branch,
        segments: option.segments,
        text: option.text,
        speaker: option.speaker,
      })),
    }));
  const incompatible: IncompatibleEvidence[] = segments
    .filter((segment) => segment.status === "disputed")
    .map((segment) => ({
      segment: segment.segment,
      base: segment.base,
      branches: segment.alternatives.map((option) => ({
        branch: option.branch,
        segments: option.segments,
        text: option.text,
        speaker: option.speaker,
      })),
    }));
  const usable = succession.branches.map((branch) => {
    const chosen: string[] = [];
    for (const entry of segments) {
      if (entry.status === "compatible") {
        const option = entry.alternatives.find((alternative) => alternative.branch === branch.transcription);
        chosen.push(...(option?.segments ?? []));
      } else if (entry.status === "resolved" && entry.resolution?.branch === branch.transcription) {
        chosen.push(...entry.resolution.segments);
      }
    }
    const branchVersion = branchVersions.get(versionKey(branch.transcription, branch.version));
    const index = branchVersion ? segmentsOf(branchVersion) : new Map<string, Segment>();
    const found = chosen.flatMap((id) => {
      const segment = index.get(id);
      return segment ? [segment] : [];
    });
    return {
      branch: branch.transcription,
      segments: found.map((segment) => segment.id),
      text: found.map((segment) => segment.text).join(""),
    };
  });
  return {
    recording: succession.recording,
    id: succession.id,
    base: succession.base,
    branches: succession.branches.map((branch) => ({ transcription: branch.transcription, version: branch.version })),
    segments,
    simultaneous,
    incompatible,
    disputed: segments.filter((segment) => segment.status === "disputed").map((segment) => segment.segment),
    unresolved: segments.filter((segment) => segment.status === "unresolved" || segment.status === "missing")
      .map((segment) => segment.segment),
    usable,
  };
}

export interface PerspectiveCheck {
  transcription: string;
  version: number;
  perspective: "turns" | "verified";
  eligible: boolean;
  basisNeeded: string[];
  turns: { speaker: string; segments: string[] }[];
  omitted: string[];
  sourceSegments: number;
}

/**
 * Two training views of the same transcript can both be reasonable: one per
 * visitor turn, one per librarian-verified complete question. Neither view may
 * treat a passage it does not break out as never having appeared in the source,
 * so `omitted` lists those source segments explicitly.
 */
export function checkPerspective(
  version: TranscriptionVersion,
  request: { segments: string[]; perspective: "turns" | "verified" },
  correspondences: readonly Correspondence[],
  dispute?: { disputed: string[]; unresolved: string[] },
): PerspectiveCheck {
  const index = segmentsOf(version);
  const basisNeeded: string[] = [];
  const missing = request.segments.filter((id) => !index.has(id));
  if (missing.length) {
    basisNeeded.push("所选片段须存在于该转写版本");
  }
  const selected = request.segments.flatMap((id) => {
    const segment = index.get(id);
    return segment ? [segment] : [];
  });
  const withoutSpeaker = selected.filter((segment) => !segment.speaker);
  if (withoutSpeaker.length) {
    basisNeeded.push("补齐所选片段的说话人");
  }
  const turns: { speaker: string; segments: string[] }[] = [];
  for (const segment of selected) {
    if (!segment.speaker) {
      continue;
    }
    const last = turns.at(-1);
    if (last && last.speaker === segment.speaker) {
      last.segments.push(segment.id);
    } else {
      turns.push({ speaker: segment.speaker, segments: [segment.id] });
    }
  }
  const speakers = new Set(selected.map((segment) => segment.speaker).filter(Boolean));
  const positions = selected.map((segment) => version.segments.findIndex((entry) => entry.id === segment.id));
  const contiguous = positions.every((position, index) =>
    index === 0 || position === positions[index - 1]! + 1);
  if (request.perspective === "verified") {
    if (speakers.size > 1) {
      basisNeeded.push("核实所选片段属于同一个问意（同一说话人）");
    }
    if (!contiguous) {
      const linked = correspondences.some((correspondence) =>
        correspondence.verified
        && (((correspondence.from.transcription === version.transcription
          && correspondence.from.version === version.number)
          || (correspondence.to.transcription === version.transcription
            && correspondence.to.version === version.number))));
      if (!linked) {
        basisNeeded.push("跨片段问意须有已核实的对应");
      }
    }
  }
  const chosen = new Set(request.segments);
  const omitted = version.segments.filter((segment) => !chosen.has(segment.id)).map((segment) => segment.id);
  if (dispute) {
    if (dispute.disputed.length > 0) {
      basisNeeded.push(`先核实重叠区域的分歧：${dispute.disputed.join("、")}`);
    }
    if (dispute.unresolved.length > 0) {
      basisNeeded.push(`补足重叠区域缺说话人或词时间的对应：${dispute.unresolved.join("、")}`);
    }
  }
  return {
    transcription: version.transcription,
    version: version.number,
    perspective: request.perspective,
    eligible: basisNeeded.length === 0,
    basisNeeded,
    turns,
    omitted,
    sourceSegments: version.segments.length,
  };
}
