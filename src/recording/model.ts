import { invalid } from "../errors.js";
import { choice, fields, id, integer, labelText, list, string, unique } from "../input.js";

export type Speaker = string;

export interface Word {
  text: string;
  start: number | null;
  end: number | null;
}

export interface Segment {
  id: string;
  text: string;
  speaker: Speaker | null;
  start: number | null;
  end: number | null;
  words: Word[];
}

export type Scope =
  | { kind: "full" }
  | { kind: "partial"; start: number; end: number };

export interface Basis {
  transcription: string;
  version: number;
}

export interface TranscriptionVersion {
  recording: string;
  transcription: string;
  number: number;
  parent: number | null;
  basis: Basis | null;
  actor: string;
  source: string;
  note: string;
  confirmedBy: string | null;
  confirmedAt: string | null;
  scope: Scope;
  segments: Segment[];
}

export interface Recording {
  id: string;
  project: string;
  institution: string;
  reference: string;
  duration: number;
  note: string;
  author: string;
  version: number;
  createdAt: string;
}

export interface Transcription {
  recording: string;
  id: string;
  source: string;
  actor: string;
  latest: number;
  version: number;
  createdAt: string;
}

export type Relation = "same" | "split" | "merge" | "corrected";

export interface SegmentRef {
  transcription: string;
  version: number;
  segments: string[];
}

export interface Correspondence {
  recording: string;
  id: string;
  relation: Relation;
  from: SegmentRef;
  to: SegmentRef;
  note: string;
  actor: string;
  createdAt: string;
  verified: boolean;
  verifiedBy: string | null;
  verifiedAt: string | null;
}

export interface BranchMapping {
  base: string;
  segments: string[];
}

export interface SuccessionBranch {
  transcription: string;
  version: number;
  mapping: BranchMapping[];
}

export interface Resolution {
  segment: string;
  branch: string;
  segments: string[];
  note: string;
}

export interface Succession {
  recording: string;
  id: string;
  base: SegmentRef;
  branches: SuccessionBranch[];
  resolutions: Resolution[];
  actor: string;
  createdAt: string;
}

const MAX_WORDS = 240;
const MAX_SEGMENTS = 240;

function timeValue(value: unknown, label: string, duration: number): number | null {
  if (value === undefined || value === null) {
    return null;
  }
  return integer(value, label, 0, duration);
}

function readWord(value: unknown, duration: number, position: number): Word {
  const data = fields(value, ["text"], ["startMs", "endMs"]);
  const text = string(data.text, `词 ${position + 1} 原文`, 200);
  const start = timeValue(data.startMs, `词 ${position + 1} 起点`, duration);
  const end = timeValue(data.endMs, `词 ${position + 1} 终点`, duration);
  if ((start === null) !== (end === null)) {
    invalid(`词 ${position + 1} 的起止时间须同时给出或同时省略`);
  }
  if (start !== null && end !== null && start >= end) {
    invalid(`词 ${position + 1} 的终点须晚于起点`);
  }
  return { text, start, end };
}

function readSegment(value: unknown, duration: number, position: number): Segment {
  const data = fields(value, ["id", "text"], ["speaker", "startMs", "endMs", "words"]);
  const segmentId = id(data.id, `片段 ${position + 1} 编号`);
  const text = string(data.text, `片段 ${position + 1} 原文`, 2000);
  const speaker = data.speaker === undefined || data.speaker === null
    ? null
    : labelText(data.speaker, `片段 ${position + 1} 说话人`, 60);
  const words = data.words === undefined
    ? []
    : list(data.words, `片段 ${position + 1} 词`, 1, MAX_WORDS)
      .map((part, index) => readWord(part, duration, index));
  if (words.length && words.map((word) => word.text).join("") !== text) {
    invalid(`片段 ${position + 1} 的词原文须按序拼成片段原文`);
  }
  const known = words.filter((word): word is Word & { start: number; end: number } =>
    word.start !== null && word.end !== null);
  for (const [index, word] of known.entries()) {
    if (index > 0 && known[index - 1]!.end > word.start) {
      invalid(`片段 ${position + 1} 的词区间须按起点排列且互不重叠`);
    }
  }
  const declaredStart = timeValue(data.startMs, `片段 ${position + 1} 起点`, duration);
  const declaredEnd = timeValue(data.endMs, `片段 ${position + 1} 终点`, duration);
  if ((declaredStart === null) !== (declaredEnd === null)) {
    invalid(`片段 ${position + 1} 的起止时间须同时给出或同时省略`);
  }
  if (declaredStart !== null && declaredEnd !== null && declaredStart >= declaredEnd) {
    invalid(`片段 ${position + 1} 的终点须晚于起点`);
  }
  const start = declaredStart ?? known[0]?.start ?? null;
  const end = declaredEnd ?? known.at(-1)?.end ?? null;
  if (start !== null && end !== null && known.length
    && (start > known[0]!.start || end < known.at(-1)!.end)) {
    invalid(`片段 ${position + 1} 的区间须包住其全部已知词`);
  }
  return { id: segmentId, text, speaker, start, end, words };
}

function readSegments(value: unknown, duration: number): Segment[] {
  const segments = list(value, "转写片段", 1, MAX_SEGMENTS).map((part, index) => readSegment(part, duration, index));
  unique(segments.map((segment) => segment.id), "片段编号");
  const timed = segments.filter((segment) => segment.start !== null && segment.end !== null);
  for (const [index, segment] of timed.entries()) {
    if (index > 0 && timed[index - 1]!.start! > segment.start!) {
      invalid("转写片段须按已知起点排列");
    }
  }
  return segments;
}

function readScope(value: unknown, duration: number): Scope {
  const data = fields(value, ["kind"], ["startMs", "endMs"]);
  if (data.kind === "full") {
    return { kind: "full" };
  }
  if (data.kind !== "partial") {
    invalid("转写范围须为 full 或 partial");
  }
  const start = integer(data.startMs, "局部转写起点", 0, duration);
  const end = integer(data.endMs, "局部转写终点", 0, duration);
  if (start >= end) {
    invalid("局部转写终点须晚于起点");
  }
  return { kind: "partial", start, end };
}

function readConfirmed(value: unknown): boolean {
  if (typeof value !== "boolean") {
    invalid("确认标记须为布尔值");
  }
  return value;
}

export interface TranscriptionDraft {
  source: string;
  note: string;
  confirmed: boolean;
  scope: Scope;
  segments: Segment[];
}

export function readRecording(value: unknown): Omit<Recording, "author" | "version" | "createdAt"> {
  const data = fields(value, ["id", "project", "institution", "reference", "durationMs", "note"]);
  return {
    id: id(data.id, "录音编号"),
    project: id(data.project, "所属项目"),
    institution: labelText(data.institution, "采集馆", 120),
    reference: labelText(data.reference, "馆藏引用", 120),
    duration: integer(data.durationMs, "录音时长", 1),
    note: labelText(data.note, "录音说明", 500),
  };
}

export function readNewTranscription(value: unknown, duration: number): TranscriptionDraft & { transcription: string } {
  const data = fields(value, ["transcription", "source", "note", "confirmed", "segments"], ["scope"]);
  return {
    transcription: id(data.transcription, "转写编号"),
    source: labelText(data.source, "转写来源", 160),
    note: labelText(data.note, "转写说明", 500),
    confirmed: readConfirmed(data.confirmed),
    scope: data.scope === undefined ? { kind: "full" } : readScope(data.scope, duration),
    segments: readSegments(data.segments, duration),
  };
}

export function readTranscriptionRevision(
  value: unknown,
  duration: number,
  expected: { version: number; parent: number },
): TranscriptionDraft & { basis: Basis | null } {
  const data = fields(value, ["version", "source", "note", "confirmed", "segments"], ["scope", "basis"]);
  if (integer(data.version, "当前转写版本", 1) !== expected.version) {
    invalid("当前转写版本与提交的版本不一致", { version: expected.version });
  }
  const basisData = data.basis === undefined ? null : fields(data.basis, ["transcription", "version"]);
  const basis = basisData && {
    transcription: id(basisData.transcription, "依据转写"),
    version: integer(basisData.version, "依据转写版本", 1),
  };
  return {
    basis,
    source: labelText(data.source, "转写来源", 160),
    note: labelText(data.note, "转写说明", 500),
    confirmed: readConfirmed(data.confirmed),
    scope: data.scope === undefined ? { kind: "full" } : readScope(data.scope, duration),
    segments: readSegments(data.segments, duration),
  };
}

export function readSegmentsForScope(segments: readonly Segment[], scope: Scope): void {
  if (scope.kind !== "partial") {
    return;
  }
  for (const segment of segments) {
    if (segment.start !== null && segment.end !== null
      && (segment.start < scope.start || segment.end > scope.end)) {
      invalid("局部转写不得超出声明范围", { segment: segment.id });
    }
  }
}

export function readSegmentRef(value: unknown, label = "片段"): SegmentRef {
  const data = fields(value, ["transcription", "version", "segments"]);
  const segments = list(data.segments, `${label}编号`, 1, 64).map((part) => id(part, `${label}编号`));
  unique(segments, `${label}编号`);
  return {
    transcription: id(data.transcription, "转写编号"),
    version: integer(data.version, "转写版本", 1),
    segments,
  };
}

export function readCorrespondence(value: unknown): {
  id: string;
  relation: Relation;
  note: string;
  verified: boolean;
  from: SegmentRef;
  to: SegmentRef;
} {
  const data = fields(value, ["id", "relation", "from", "to", "note"], ["verified"]);
  const relation = choice(data.relation, "对应关系", ["same", "split", "merge", "corrected"] as const);
  const from = readSegmentRef(data.from, "起始片段");
  const to = readSegmentRef(data.to, "目标片段");
  if (from.transcription === to.transcription && from.version === to.version) {
    invalid("对应关系须连接两份不同转写版本");
  }
  if ((relation === "same" || relation === "corrected")
    && (from.segments.length !== 1 || to.segments.length !== 1)) {
    invalid(`${relation} 对应须为一对一片段`);
  }
  if (relation === "split" && (from.segments.length !== 1 || to.segments.length < 2)) {
    invalid("split 对应须由一个片段分为多个片段");
  }
  if (relation === "merge" && (from.segments.length < 2 || to.segments.length !== 1)) {
    invalid("merge 对应须由多个片段合为一个片段");
  }
  if (data.verified !== undefined && typeof data.verified !== "boolean") {
    invalid("核实标记须为布尔值");
  }
  return {
    id: id(data.id, "对应编号"),
    relation,
    note: labelText(data.note, "对应说明", 500),
    verified: data.verified === true,
    from,
    to,
  };
}

export function readSuccession(value: unknown): {
  id: string;
  base: SegmentRef;
  branches: SuccessionBranch[];
  resolutions: Resolution[];
} {
  const data = fields(value, ["id", "base", "branches"], ["resolutions"]);
  const base = readSegmentRef(data.base, "基础片段");
  const branches = list(data.branches, "补正分支", 2, 4).map((part): SuccessionBranch => {
    const entry = fields(part, ["transcription", "version"], ["mapping"]);
    const mapping = entry.mapping === undefined
      ? []
      : list(entry.mapping, "片段对应", 1, base.segments.length).map((item) => {
        const pair = fields(item, ["base", "segments"]);
        const segmentId = id(pair.base, "基础片段");
        if (!base.segments.includes(segmentId)) {
          invalid("片段对应须以所选基础片段为键", { base: segmentId });
        }
        const segments = list(pair.segments, "对应片段", 1, 64).map((value) => id(value, "对应片段"));
        unique(segments, "对应片段");
        return { base: segmentId, segments };
      });
    unique(mapping.map((entry) => entry.base), "片段对应的基础片段");
    return {
      transcription: id(entry.transcription, "转写编号"),
      version: integer(entry.version, "转写版本", 1),
      mapping,
    };
  });
  unique(branches.map((branch) => `${branch.transcription}@${branch.version}`), "补正分支");
  const resolutions = data.resolutions === undefined
    ? []
    : list(data.resolutions, "争议核实", 1, 64).map((part) => {
      const entry = fields(part, ["segment", "branch", "segments", "note"]);
      const segments = list(entry.segments, "采信片段", 1, 64).map((item) => id(item, "采信片段"));
      unique(segments, "采信片段");
      const segment = id(entry.segment, "争议片段");
      if (!base.segments.includes(segment)) {
        invalid("争议核实须针对所选基础片段", { segment });
      }
      return {
        segment,
        branch: id(entry.branch, "采信分支"),
        segments,
        note: labelText(entry.note, "核实说明", 500),
      };
    });
  unique(resolutions.map((resolution) => resolution.segment), "争议片段");
  return { id: id(data.id, "接续编号"), base, branches, resolutions };
}

export function readPerspective(value: unknown): {
  segments: string[];
  perspective: "turns" | "verified";
  succession?: string;
} {
  const data = fields(value, ["segments", "perspective"], ["succession"]);
  const segments = list(data.segments, "所选片段", 1, 64).map((part) => id(part, "所选片段"));
  unique(segments, "所选片段");
  return {
    segments,
    perspective: choice(data.perspective, "文字视角", ["turns", "verified"] as const),
    succession: data.succession === undefined ? undefined : id(data.succession, "接续编号"),
  };
}

export function readResolution(value: unknown): Resolution {
  const data = fields(value, ["segment", "branch", "segments", "note"]);
  const segments = list(data.segments, "采信片段", 1, 64).map((item) => id(item, "采信片段"));
  unique(segments, "采信片段");
  return {
    segment: id(data.segment, "争议片段"),
    branch: id(data.branch, "采信分支"),
    segments,
    note: labelText(data.note, "核实说明", 500),
  };
}

export function readConsumer(value: unknown): { id: string; name: string } {
  const data = fields(value, ["id", "name"]);
  return { id: id(data.id, "使用方编号"), name: labelText(data.name, "使用方名称", 120) };
}

export function intervalOverlap(
  left: { start: number | null; end: number | null },
  right: { start: number | null; end: number | null },
): number | null {
  if (left.start === null || left.end === null || right.start === null || right.end === null) {
    return null;
  }
  return Math.max(0, Math.min(left.end, right.end) - Math.max(left.start, right.start));
}
