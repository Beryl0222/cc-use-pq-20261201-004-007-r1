import { conflict, missing } from "../errors.js";
import type { Corpus } from "../storage/corpus.js";
import {
  analyzeSuccession, checkPerspective, pairCandidates,
  type PerspectiveCheck, type SuccessionReport,
} from "./alignment.js";
import {
  readCorrespondence, readNewTranscription, readPerspective, readRecording, readResolution,
  readSegmentsForScope, readSuccession, readTranscriptionRevision,
  type Correspondence, type Recording, type Segment, type Succession,
  type Transcription, type TranscriptionVersion,
} from "./model.js";

export interface RecordingOptions {
  after: string;
  limit: number;
  project?: string;
}

export interface VersionView {
  number: number;
  parent: number | null;
  actor: string;
  source: string;
  note: string;
  confirmed: boolean;
  confirmedBy: string | null;
  confirmedAt: string | null;
  scope: TranscriptionVersion["scope"];
  basis: TranscriptionVersion["basis"];
  segments: Segment[];
}

function versionView(version: TranscriptionVersion): VersionView {
  return {
    number: version.number,
    parent: version.parent,
    actor: version.actor,
    source: version.source,
    note: version.note,
    confirmed: Boolean(version.confirmedBy),
    confirmedBy: version.confirmedBy,
    confirmedAt: version.confirmedAt,
    scope: version.scope,
    basis: version.basis,
    segments: version.segments,
  };
}

export class Recordings {
  constructor(private readonly corpus: Corpus, private readonly clock: () => string) {}

  create(value: unknown, actor: string): Recording {
    const data = readRecording(value);
    if (!this.corpus.taxonomy(data.project)) {
      missing("所属项目");
    }
    if (this.corpus.recording(data.id)) {
      conflict("recording_exists", "录音编号已存在");
    }
    this.corpus.addRecording({ ...data, author: actor, version: 1, createdAt: this.clock() });
    return this.corpus.recording(data.id)!;
  }

  private recording(recordingId: string): Recording {
    return this.corpus.recording(recordingId) ?? missing("录音");
  }

  private transcription(recordingId: string, transcriptionId: string): Transcription {
    return this.corpus.transcription(recordingId, transcriptionId) ?? missing("转写");
  }

  private version(recordingId: string, transcriptionId: string, number: number): TranscriptionVersion {
    return this.corpus.transcriptionVersion(recordingId, transcriptionId, number) ?? missing("转写版本");
  }

  detail(recordingId: string) {
    const recording = this.recording(recordingId);
    return {
      recording,
      transcriptions: this.corpus.transcriptions(recordingId).map((transcription) => ({
        ...transcription,
        versions: this.corpus.transcriptionVersions(recordingId, transcription.id).map(versionView),
      })),
      correspondences: this.corpus.correspondences(recordingId),
      successions: this.corpus.successions(recordingId),
    };
  }

  list(options: RecordingOptions) {
    if (options.project) {
      this.project(options.project);
    }
    const rows = this.corpus.recordings(options.project, options.after, options.limit + 1);
    const items = rows.slice(0, options.limit).map((row) => ({
      id: row.id,
      project: row.project,
      institution: row.institution,
      reference: row.reference,
      duration: row.duration,
      version: row.version,
    }));
    return { items, next: rows.length > options.limit ? items.at(-1)!.id : null };
  }

  private project(project: string): void {
    if (!this.corpus.taxonomy(project)) {
      missing("所属项目");
    }
  }

  addTranscription(recordingId: string, value: unknown, actor: string) {
    const recording = this.recording(recordingId);
    const data = readNewTranscription(value, recording.duration);
    if (data.scope.kind === "partial") {
      conflict("initial_scope", "首份转写须覆盖整段录音；局部转写请以补正版本提交");
    }
    readSegmentsForScope(data.segments, data.scope);
    if (this.corpus.transcription(recordingId, data.transcription)) {
      conflict("transcription_exists", "该录音下已有同编号转写");
    }
    const at = this.clock();
    this.corpus.addTranscription({
      recording: recordingId,
      id: data.transcription,
      source: data.source,
      actor,
      latest: 1,
      version: 1,
      createdAt: at,
    });
    this.corpus.addTranscriptionVersion({
      recording: recordingId,
      transcription: data.transcription,
      number: 1,
      parent: null,
      basis: null,
      actor,
      source: data.source,
      note: data.note,
      confirmedBy: data.confirmed ? actor : null,
      confirmedAt: data.confirmed ? at : null,
      scope: data.scope,
      segments: data.segments,
    });
    return this.transcriptionDetail(recordingId, data.transcription);
  }

  reviseTranscription(recordingId: string, transcriptionId: string, value: unknown, actor: string) {
    const recording = this.recording(recordingId);
    const transcription = this.transcription(recordingId, transcriptionId);
    const data = readTranscriptionRevision(value, recording.duration, {
      version: transcription.version,
      parent: transcription.latest,
    });
    readSegmentsForScope(data.segments, data.scope);
    if (data.basis) {
      const basis = this.corpus.transcriptionVersion(recordingId, data.basis.transcription, data.basis.version);
      if (!basis) {
        missing("依据转写版本");
      }
    }
    const at = this.clock();
    this.corpus.addTranscriptionVersion({
      recording: recordingId,
      transcription: transcriptionId,
      number: transcription.latest + 1,
      parent: transcription.latest,
      basis: data.basis,
      actor,
      source: data.source,
      note: data.note,
      confirmedBy: data.confirmed ? actor : null,
      confirmedAt: data.confirmed ? at : null,
      scope: data.scope,
      segments: data.segments,
    });
    this.corpus.touchTranscription(recordingId, transcriptionId);
    return this.transcriptionDetail(recordingId, transcriptionId);
  }

  transcriptionDetail(recordingId: string, transcriptionId: string) {
    const transcription = this.transcription(recordingId, transcriptionId);
    return {
      transcription,
      versions: this.corpus.transcriptionVersions(recordingId, transcriptionId).map(versionView),
    };
  }

  candidates(recordingId: string, query: { from: string; fromVersion: number; to: string; toVersion: number }) {
    this.recording(recordingId);
    const from = this.version(recordingId, query.from, query.fromVersion);
    const to = this.version(recordingId, query.to, query.toVersion);
    if (from.transcription === to.transcription && from.number === to.number) {
      conflict("same_version", "候选须连接两个不同转写版本");
    }
    return {
      from: { transcription: from.transcription, version: from.number },
      to: { transcription: to.transcription, version: to.number },
      note: "区间相近与同字仅用于提名候选；须提交已核实的对应才能承接证据",
      items: pairCandidates(from, to),
    };
  }

  addCorrespondence(recordingId: string, value: unknown, actor: string): Correspondence {
    this.recording(recordingId);
    const data = readCorrespondence(value);
    const from = this.version(recordingId, data.from.transcription, data.from.version);
    const to = this.version(recordingId, data.to.transcription, data.to.version);
    this.requireSegments(from, data.from.segments);
    this.requireSegments(to, data.to.segments);
    if (this.corpus.correspondence(recordingId, data.id)) {
      conflict("correspondence_exists", "对应编号已存在");
    }
    const at = this.clock();
    this.corpus.addCorrespondence({
      recording: recordingId,
      id: data.id,
      relation: data.relation,
      from: data.from,
      to: data.to,
      note: data.note,
      actor,
      createdAt: at,
      verified: data.verified,
      verifiedBy: data.verified ? actor : null,
      verifiedAt: data.verified ? at : null,
    });
    return this.corpus.correspondence(recordingId, data.id)!;
  }

  private requireSegments(version: TranscriptionVersion, segments: readonly string[]): void {
    const known = new Set(version.segments.map((segment) => segment.id));
    for (const segment of segments) {
      if (!known.has(segment)) {
        conflict("unknown_segment", "该转写版本中不存在此片段", { segment });
      }
    }
  }

  previewSuccession(recordingId: string, value: unknown): SuccessionReport {
    this.recording(recordingId);
    const data = readSuccession(value);
    this.validateSuccession(recordingId, data);
    return this.report(recordingId, { ...data, recording: recordingId, actor: "", createdAt: "" });
  }

  addSuccession(recordingId: string, value: unknown, actor: string): SuccessionReport {
    this.recording(recordingId);
    const data = readSuccession(value);
    this.validateSuccession(recordingId, data);
    if (this.corpus.succession(recordingId, data.id)) {
      conflict("succession_exists", "接续编号已存在");
    }
    this.corpus.addSuccession({ ...data, recording: recordingId, actor, createdAt: this.clock() });
    return this.report(recordingId, { ...data, recording: recordingId, actor, createdAt: "" });
  }

  succession(recordingId: string, successionId: string) {
    this.recording(recordingId);
    return this.report(recordingId, this.corpus.succession(recordingId, successionId) ?? missing("接续"));
  }

  resolveDispute(recordingId: string, successionId: string, value: unknown) {
    this.recording(recordingId);
    const succession = this.corpus.succession(recordingId, successionId) ?? missing("接续");
    const resolution = readResolution(value);
    if (!succession.base.segments.includes(resolution.segment)) {
      conflict("unknown_segment", "争议片段须在所选基础片段内", { segment: resolution.segment });
    }
    const branch = succession.branches.find((entry) => entry.transcription === resolution.branch);
    if (!branch) {
      conflict("unknown_branch", "核实须采信某个补正分支", { branch: resolution.branch });
    }
    const version = this.version(recordingId, branch.transcription, branch.version);
    this.requireSegments(version, resolution.segments);
    const resolutions = succession.resolutions.filter((entry) => entry.segment !== resolution.segment);
    resolutions.push(resolution);
    this.corpus.updateSuccession({ ...succession, resolutions });
    return this.report(recordingId, { ...succession, resolutions });
  }

  private validateSuccession(recordingId: string, data: ReturnType<typeof readSuccession>): void {
    const base = this.version(recordingId, data.base.transcription, data.base.version);
    this.requireSegments(base, data.base.segments);
    for (const branch of data.branches) {
      const version = this.version(recordingId, branch.transcription, branch.version);
      if (version.transcription === base.transcription && version.number === base.number) {
        conflict("same_version", "补正分支须与基础转写不同");
      }
      if (!data.base.transcription) {
        conflict("invalid_succession", "接续须标明基础转写");
      }
      for (const entry of branch.mapping) {
        this.requireSegments(version, entry.segments);
      }
    }
    for (const resolution of data.resolutions) {
      const branch = data.branches.find((entry) => entry.transcription === resolution.branch);
      if (!branch) {
        conflict("unknown_branch", "核实须采信某个补正分支", { branch: resolution.branch });
      }
      const version = this.version(recordingId, branch.transcription, branch.version);
      this.requireSegments(version, resolution.segments);
    }
  }

  private report(recordingId: string, succession: Succession): SuccessionReport {
    return analyzeSuccession(
      succession,
      this.corpus.allTranscriptionVersions(recordingId),
      this.corpus.correspondences(recordingId),
    );
  }

  perspective(
    recordingId: string,
    transcriptionId: string,
    number: number,
    value: unknown,
  ): PerspectiveCheck {
    this.recording(recordingId);
    const version = this.version(recordingId, transcriptionId, number);
    const data = readPerspective(value);
    this.requireSegments(version, data.segments);
    const dispute = data.succession
      ? this.succession(recordingId, data.succession)
      : undefined;
    return checkPerspective(version, data, this.corpus.correspondences(recordingId), dispute);
  }

  // Exposed for publication provenance lookups.
  versions(recordingId: string): TranscriptionVersion[] {
    return this.corpus.allTranscriptionVersions(recordingId);
  }

  correspondencesOf(recordingId: string): Correspondence[] {
    return this.corpus.correspondences(recordingId);
  }
}
