import { conflict, invalid, missing } from "../errors.js";
import type { Corpus } from "../storage/corpus.js";
import type { Revision, RevisionSource } from "../editing/question.js";
import type { Span } from "../editing/taxonomy.js";
import type { Segment } from "./model.js";

export interface ResolvedSource {
  transcription: string;
  version: number;
  perspective: "turns" | "verified";
  segments: Segment[];
}

/**
 * Resolves a cited revision source against the stored recordings. Audio stays
 * with the collecting institution; the corpus service only checks the written
 * transcription and the source attestation.
 */
export function resolveSource(corpus: Corpus, source: RevisionSource): ResolvedSource {
  const recording = corpus.recording(source.recording);
  if (!recording) {
    missing("来源录音");
  }
  const transcription = corpus.transcription(source.recording, source.transcription);
  if (!transcription) {
    missing("来源转写");
  }
  const version = corpus.transcriptionVersion(source.recording, source.transcription, source.version);
  if (!version) {
    missing("来源转写版本");
  }
  const index = new Map(version.segments.map((segment) => [segment.id, segment]));
  const chosen: Segment[] = [];
  for (const id of source.segments) {
    const segment = index.get(id);
    if (!segment) {
      conflict("unknown_segment", "来源转写版本中不存在此片段", { segment: id });
    }
    chosen.push(segment);
  }
  if (source.perspective === "verified") {
    assertVerifiedQuestion(chosen, source);
  }
  return {
    transcription: transcription.id,
    version: version.number,
    perspective: source.perspective,
    segments: chosen,
  };
}

function assertVerifiedQuestion(segments: readonly Segment[], source: RevisionSource): void {
  const missingSpeaker = segments.filter((segment) => !segment.speaker);
  if (missingSpeaker.length) {
    conflict("source_speaker_missing", "按完整问题核对的文字视角须写明各片段说话人", {
      segments: missingSpeaker.map((segment) => segment.id),
    });
  }
  const speakers = new Set(segments.map((segment) => segment.speaker));
  if (speakers.size > 1) {
    conflict("source_not_one_question", "所引片段跨越多个说话人，不能证明属于同一个问意", {
      segments: source.segments,
    });
  }
}

export interface CarryAudit {
  qualifierProven: boolean;
  speakerChanged: boolean;
  notes: string[];
}

function speakerOf(resolved: ResolvedSource): string | null {
  const speakers = new Set(resolved.segments.map((segment) => segment.speaker).filter(Boolean));
  return speakers.size === 1 ? [...speakers][0]! : null;
}

/**
 * A qualifier may follow a draft across segments only when the new reading can
 * still prove it belongs to the same question intent. A speaker correction
 * overturns the qualifier relation even when the words still align.
 */
export function auditCarry(
  corpus: Corpus,
  previous: Revision,
  next: Revision,
  spans: readonly Span[],
): CarryAudit | undefined {
  if (!previous.source) {
    return undefined;
  }
  const qualifiers = spans.filter((span) => span.kind === "qualifier");
  const before = resolveSource(corpus, previous.source);
  const beforeSpeaker = speakerOf(before);
  if (!next.source) {
    if (qualifiers.length > 0) {
      conflict("qualifier_unproven", "承接限定证据须在新稿标明来源，以证明仍属同一问意", {
        qualifiers: qualifiers.map((span) => span.quote),
      });
    }
    return { qualifierProven: true, speakerChanged: false, notes: [] };
  }
  const after = resolveSource(corpus, next.source);
  const afterSpeaker = speakerOf(after);
  const notes: string[] = [];
  if (qualifiers.length === 0) {
    return { qualifierProven: true, speakerChanged: beforeSpeaker !== afterSpeaker, notes };
  }
  if (afterSpeaker === null) {
    conflict("qualifier_unproven", "限定跨片段时须能证明各片段仍属同一个问意（同一说话人）", {
      qualifiers: qualifiers.map((span) => span.quote),
    });
  }
  if (beforeSpeaker !== null && beforeSpeaker !== afterSpeaker) {
    conflict("speaker_corrected", "说话人更正推翻了限定关系；请改用独立审阅", {
      from: beforeSpeaker,
      to: afterSpeaker,
    });
  }
  notes.push("限定与求证仍属同一说话人的同一问意");
  return { qualifierProven: true, speakerChanged: false, notes };
}

export function validateSource(corpus: Corpus, source: RevisionSource | null): ResolvedSource | null {
  if (!source) {
    return null;
  }
  if (source.perspective !== "turns" && source.perspective !== "verified") {
    invalid("来源文字视角须为 turns 或 verified");
  }
  return resolveSource(corpus, source);
}
