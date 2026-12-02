import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import { conflict } from "../errors.js";
import type { Question, Revision } from "../editing/question.js";
import type { Decision, Vote } from "../editing/review.js";
import type { Taxonomy } from "../editing/taxonomy.js";
import type { Candidate } from "../publication/groups.js";
import type { MemberUse } from "../publication/lineage.js";
import type { CorpusRow, Manifest, Plan } from "../publication/plan.js";
import type { Partition } from "../publication/split.js";
import type {
  Correspondence, Recording, Succession, Transcription, TranscriptionVersion,
} from "../recording/model.js";
import type { PriorRow } from "../recording/independence.js";
import { initialize } from "./schema.js";

interface QuestionRow {
  id: string;
  family: string;
  channel: Question["channel"];
  batch: string;
  author: string;
  latest: number;
  version: number;
  withdrawn: number;
}

interface RevisionRow {
  item: string;
  number: number;
  taxonomy: string;
  actor: string;
  text: string;
  note: string;
  parent: number | null;
  carry: number;
  source: string | null;
}

export interface Withdrawal {
  item: string;
  actor: string;
  reason: string;
  at: string;
}

interface ReleaseSummary {
  id: string;
  taxonomy: string;
  fingerprint: string;
  actor: string;
  issuedAt: string;
  consumer: string | null;
  withdrawnMembers: number;
}

export interface Issuance extends MemberUse {
  release: string;
  group: string;
  partition: Partition | null;
  issuedAt: string;
}

interface RecordingRow {
  id: string;
  project: string;
  institution: string;
  reference: string;
  duration: number;
  note: string;
  author: string;
  version: number;
  created_at: string;
}

interface TranscriptionRow {
  recording: string;
  id: string;
  source: string;
  actor: string;
  latest: number;
  version: number;
  created_at: string;
}

interface VersionRow {
  recording: string;
  transcription: string;
  number: number;
  parent: number | null;
  actor: string;
  note: string;
  confirmed_by: string | null;
  confirmed_at: string | null;
  document: string;
}

interface CorrespondenceRow {
  recording: string;
  id: string;
  from_transcription: string;
  from_version: number;
  from_segments: string;
  to_transcription: string;
  to_version: number;
  to_segments: string;
  relation: Correspondence["relation"];
  note: string;
  verified: number;
  verified_by: string | null;
  verified_at: string | null;
  actor: string;
  created_at: string;
}

interface SuccessionRow {
  recording: string;
  id: string;
  base: string;
  branches: string;
  resolutions: string;
  document: string;
  actor: string;
  created_at: string;
}

function correspondenceOf(row: CorrespondenceRow): Correspondence {
  return {
    recording: row.recording,
    id: row.id,
    relation: row.relation,
    from: {
      transcription: row.from_transcription,
      version: row.from_version,
      segments: JSON.parse(row.from_segments) as string[],
    },
    to: {
      transcription: row.to_transcription,
      version: row.to_version,
      segments: JSON.parse(row.to_segments) as string[],
    },
    note: row.note,
    actor: row.actor,
    createdAt: row.created_at,
    verified: Boolean(row.verified),
    verifiedBy: row.verified_by,
    verifiedAt: row.verified_at,
  };
}
 
export interface Release extends ReleaseSummary {
  manifest: Manifest;
}

interface CandidateRow extends QuestionRow {
  number: number;
  taxonomy: string;
  actor: string;
  text: string;
  note: string;
  parent: number | null;
  carry: number;
  source: string | null;
  decision: string | null;
}

interface QueueOptions {
  after: string;
  limit: number;
  taxonomy?: string;
}

interface QueueRow extends CandidateRow {
  voteCount: number;
  ownVote: number;
}

function decode<T>(text: string): T {
  return JSON.parse(text) as T;
}

function questionOf(row: QuestionRow): Question {
  return {
    id: row.id,
    author: row.author,
    family: row.family,
    channel: row.channel,
    batch: row.batch,
    latest: row.latest,
    version: row.version,
    withdrawn: Boolean(row.withdrawn),
  };
}

function revisionOf(row: RevisionRow): Revision {
  return {
    itemId: row.item,
    number: row.number,
    taxonomy: row.taxonomy,
    actor: row.actor,
    text: row.text,
    note: row.note,
    parent: row.parent,
    carry: Boolean(row.carry),
    source: row.source === null ? null : decode<Revision["source"]>(row.source),
  };
}

function candidateOf(row: CandidateRow): Candidate {
  return {
    question: questionOf(row),
    revision: revisionOf({ ...row, item: row.id, source: row.source ?? null }),
    decision: row.decision === null ? undefined : decode<Decision>(row.decision),
  };
}

const selectCandidate = `
  SELECT q.*, r.number, r.taxonomy, r.actor, r.text, r.note, r.parent, r.carry, r.source,
    d.document AS decision
  FROM questions q
  JOIN revisions r ON r.item = q.id AND r.number = q.latest
  LEFT JOIN decisions d ON d.item = r.item AND d.revision = r.number
`;

const releaseSummary = `
  rel.id, rel.taxonomy, rel.fingerprint, rel.actor, rel.issued_at AS issuedAt, rel.consumer,
  (SELECT count(*) FROM release_rows rr JOIN withdrawals w ON w.item = rr.item
   WHERE rr.release = rel.id) AS withdrawnMembers
`;

export class Corpus {
  private readonly db: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();

  constructor(file: string) {
    this.db = new DatabaseSync(file);
    try {
      initialize(this.db);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }

  private statement(sql: string): StatementSync {
    const existing = this.statements.get(sql);
    if (existing) {
      return existing;
    }
    const prepared = this.db.prepare(sql);
    this.statements.set(sql, prepared);
    return prepared;
  }

  private one<T>(sql: string, ...values: SQLInputValue[]): T | undefined {
    return this.statement(sql).get(...values) as T | undefined;
  }

  private all<T>(sql: string, ...values: SQLInputValue[]): T[] {
    return this.statement(sql).all(...values) as T[];
  }

  private run(sql: string, ...values: SQLInputValue[]): void {
    this.statement(sql).run(...values);
  }

  transaction<T>(write: boolean, work: () => T): T {
    this.db.exec(write ? "BEGIN IMMEDIATE" : "BEGIN");
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  request<T>(actor: string, key: string, digest: string, work: () => T): { data: T; replayed: boolean } {
    return this.transaction(true, () => {
      const previous = this.one<{ digest: string; response: string }>(
        "SELECT digest, response FROM requests WHERE actor = ? AND request_key = ?", actor, key,
      );
      if (previous) {
        if (digest !== previous.digest) {
          conflict("request_reused", "该操作编号已用于不同的请求内容");
        }
        return { data: decode<T>(previous.response), replayed: true };
      }
      const data = work();
      this.run("INSERT INTO requests VALUES (?, ?, ?, ?)", actor, key, digest, JSON.stringify(data));
      return { data, replayed: false };
    });
  }

  addTaxonomy(taxonomy: Taxonomy): void {
    this.run("INSERT INTO taxonomies VALUES (?, ?)", taxonomy.id, JSON.stringify(taxonomy));
  }

  taxonomy(id: string): Taxonomy | undefined {
    const row = this.one<{ document: string }>("SELECT document FROM taxonomies WHERE id = ?", id);
    return row && decode<Taxonomy>(row.document);
  }

  taxonomies(after: string, limit: number): Taxonomy[] {
    return this.all<{ document: string }>(
      "SELECT document FROM taxonomies WHERE id > ? ORDER BY id LIMIT ?", after, limit,
    ).map((row) => decode<Taxonomy>(row.document));
  }

  addQuestion(question: Question, revision: Revision): void {
    this.run(
      "INSERT INTO questions (id, author, family, channel, batch, latest, version) VALUES (?, ?, ?, ?, ?, ?, ?)",
      question.id, question.author, question.family, question.channel, question.batch, question.latest, question.version,
    );
    this.addRevision(revision);
  }

  question(id: string): Question | undefined {
    const row = this.one<QuestionRow>("SELECT * FROM questions WHERE id = ?", id);
    return row && questionOf(row);
  }

  addRevision(revision: Revision): void {
    this.run(
      "INSERT INTO revisions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      revision.itemId, revision.number, revision.taxonomy, revision.actor, revision.text,
      revision.note, revision.parent, Number(revision.carry),
      revision.source === null ? null : JSON.stringify(revision.source),
    );
    if (revision.parent !== null) {
      this.run("UPDATE questions SET latest = ?, version = version + 1 WHERE id = ?", revision.number, revision.itemId);
    }
  }

  revision(item: string, number: number): Revision | undefined {
    const row = this.one<RevisionRow>("SELECT * FROM revisions WHERE item = ? AND number = ?", item, number);
    return row && revisionOf(row);
  }

  revisions(item: string, after: number, limit: number): Revision[] {
    return this.all<RevisionRow>(
      "SELECT * FROM revisions WHERE item = ? AND number > ? ORDER BY number LIMIT ?", item, after, limit,
    ).map(revisionOf);
  }

  votes(item: string, revision: number): Vote[] {
    return this.all<{ actor: string; annotation: string }>(
      "SELECT actor, annotation FROM votes WHERE item = ? AND revision = ? ORDER BY seat", item, revision,
    ).map((record) => ({ actor: record.actor, annotation: decode<Vote["annotation"]>(record.annotation) }));
  }

  addVote(item: string, revision: number, seat: number, vote: Vote): void {
    this.run("INSERT INTO votes VALUES (?, ?, ?, ?, ?)", item, revision, seat, vote.actor, JSON.stringify(vote.annotation));
    this.touch(item);
  }

  decision(item: string, revision: number): Decision | undefined {
    const row = this.one<{ document: string }>(
      "SELECT document FROM decisions WHERE item = ? AND revision = ?", item, revision,
    );
    return row && decode<Decision>(row.document);
  }

  addDecision(item: string, revision: number, decision: Decision): void {
    this.run("INSERT INTO decisions VALUES (?, ?, ?)", item, revision, JSON.stringify(decision));
  }

  touch(item: string): void {
    this.run("UPDATE questions SET version = version + 1 WHERE id = ?", item);
  }

  withdraw(item: string, actor: string, reason: string, at: string): void {
    this.run("INSERT INTO withdrawals VALUES (?, ?, ?, ?)", item, actor, reason, at);
    this.run("UPDATE questions SET withdrawn = 1, version = version + 1 WHERE id = ?", item);
  }

  withdrawal(item: string): Withdrawal | undefined {
    return this.one<Withdrawal>("SELECT * FROM withdrawals WHERE item = ?", item);
  }

  candidates(taxonomy: string, limit: number): Candidate[] {
    return this.all<CandidateRow>(
      selectCandidate + " WHERE r.taxonomy = ? AND q.withdrawn = 0 ORDER BY q.id LIMIT ?", taxonomy, limit,
    ).map(candidateOf);
  }

  queue(role: "reviewer" | "adjudicator", actor: string, options: QueueOptions) {
    const counts = `(SELECT COUNT(*) FROM votes v WHERE v.item = q.id AND v.revision = q.latest)`;
    const self = `(SELECT COUNT(*) FROM votes v WHERE v.item = q.id AND v.revision = q.latest AND v.actor = ?)`;
    const select = selectCandidate.replace("d.document AS decision", `d.document AS decision, ${counts} AS voteCount, ${self} AS ownVote`);
    const seatCondition = role === "reviewer" ? "voteCount < 2" : "voteCount = 2";
    const rows = this.all<QueueRow>(`
      SELECT * FROM (${select}
        WHERE q.id > ? AND q.withdrawn = 0 AND d.document IS NULL
          AND q.author <> ? AND r.actor <> ? AND (? IS NULL OR r.taxonomy = ?)
      ) AS eligible
      WHERE ownVote = 0 AND ${seatCondition}
      ORDER BY id LIMIT ?
    `, actor, options.after, actor, actor, options.taxonomy ?? null, options.taxonomy ?? null, options.limit);
    return rows.map((row) => ({ ...candidateOf(row), voteCount: row.voteCount }));
  }

  addRelease(id: string, actor: string, date: string, plan: Plan, consumer: string | null = null): void {
    this.run(
      "INSERT INTO releases VALUES (?, ?, ?, ?, ?, ?, ?)",
      id, plan.manifest.taxonomy.id, plan.fingerprint, JSON.stringify(plan.manifest), actor, date, consumer,
    );
    for (const group of plan.manifest.groups) {
      for (const use of group.uses) {
        this.run("INSERT INTO release_members VALUES (?, ?, ?, ?, ?, ?, ?)",
          id, use.itemId, use.revision, group.id, group.partition, use.status, use.representedBy);
      }
    }
    for (const row of plan.rows) {
      this.run(
        "INSERT INTO release_rows VALUES (?, ?, ?, ?, ?, ?)",
        id, row.itemId, row.revision, row.view, row.partition, JSON.stringify(row),
      );
    }
  }

  release(id: string): Release | undefined {
    const row = this.one<ReleaseSummary & { manifest: string }>(
      `SELECT ${releaseSummary}, rel.manifest FROM releases rel WHERE rel.id = ?`, id,
    );
    return row && { ...row, manifest: decode<Manifest>(row.manifest) };
  }

  releases(after: string, limit: number, taxonomy?: string, consumer?: string): ReleaseSummary[] {
    return this.all<ReleaseSummary>(
      `SELECT ${releaseSummary} FROM releases rel
      WHERE rel.id > ? AND (? IS NULL OR rel.taxonomy = ?) AND (? IS NULL OR rel.consumer = ?)
      ORDER BY rel.id LIMIT ?`, after, taxonomy ?? null, taxonomy ?? null, consumer ?? null, consumer ?? null, limit,
    );
  }

  issuances(itemId: string, after: string, limit: number): Issuance[] {
    return this.all<Issuance>(`
      SELECT m.item AS itemId, m.revision, m.release, m.group_id AS "group", m.partition,
        m.status, m.represented_by AS representedBy, rel.issued_at AS issuedAt
      FROM release_members m JOIN releases rel ON rel.id = m.release
      WHERE m.item = ? AND m.release > ? ORDER BY m.release LIMIT ?
    `, itemId, after, limit);
  }

  releaseRows(id: string, partition: Partition, view = ""): CorpusRow[] {
    if (view === "") {
      return this.all<{ document: string }>(
        "SELECT document FROM release_rows WHERE release = ? AND partition = ? ORDER BY item, view",
        id, partition,
      ).map((row) => decode<CorpusRow>(row.document));
    }
    return this.all<{ document: string }>(
      "SELECT document FROM release_rows WHERE release = ? AND partition = ? AND view = ? ORDER BY item",
      id, partition, view,
    ).map((row) => decode<CorpusRow>(row.document));
  }

  releaseConsumer(id: string): string | null {
    return this.one<{ consumer: string | null }>("SELECT consumer FROM releases WHERE id = ?", id)?.consumer ?? null;
  }

  addConsumer(id: string, name: string): void {
    this.run("INSERT INTO consumers VALUES (?, ?)", id, name);
  }

  consumer(id: string): { id: string; name: string } | undefined {
    return this.one<{ id: string; name: string }>("SELECT id, name FROM consumers WHERE id = ?", id);
  }

  consumerReleases(consumer: string): string[] {
    return this.all<{ id: string }>(
      "SELECT id FROM releases WHERE consumer = ? ORDER BY id", consumer,
    ).map((row) => row.id);
  }

  consumerTrainingProvenance(release: string, consumer: string): (PriorRow & { release: string })[] {
    const rows = this.all<{ item: string; revision: number; document: string }>(
      `SELECT rr.item, rr.revision, rr.document FROM release_rows rr
       JOIN releases rel ON rel.id = rr.release
       WHERE rr.release = ? AND rel.consumer = ? AND rr.partition = 'train' ORDER BY rr.item`,
      release, consumer,
    );
    const seen = new Set<string>();
    const result: PriorRow[] = [];
    for (const row of rows) {
      const document = decode<CorpusRow>(row.document);
      const revision = this.revision(row.item, row.revision);
      if (!revision?.source) {
        continue;
      }
      const marker = `${revision.source.recording}|${revision.source.transcription}|${revision.source.version}|${revision.source.segments.join(",")}`;
      if (seen.has(marker)) {
        continue;
      }
      seen.add(marker);
      result.push({
        itemId: document.itemId,
        release,
        recording: revision.source.recording,
        transcription: revision.source.transcription,
        version: revision.source.version,
        segments: revision.source.segments,
      });
    }
    return result;
  }

  addRecording(recording: Recording): void {
    this.run(
      "INSERT INTO recordings VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      recording.id, recording.project, recording.institution, recording.reference,
      recording.duration, recording.note, recording.author, recording.version, recording.createdAt,
    );
  }

  recording(id: string): Recording | undefined {
    const row = this.one<RecordingRow>("SELECT * FROM recordings WHERE id = ?", id);
    return row && {
      id: row.id,
      project: row.project,
      institution: row.institution,
      reference: row.reference,
      duration: row.duration,
      note: row.note,
      author: row.author,
      version: row.version,
      createdAt: row.created_at,
    };
  }

  recordings(project: string | undefined, after: string, limit: number): Recording[] {
    return this.all<RecordingRow>(
      `SELECT * FROM recordings WHERE id > ? AND (? IS NULL OR project = ?) ORDER BY id LIMIT ?`,
      after, project ?? null, project ?? null, limit,
    ).map((row) => ({
      id: row.id,
      project: row.project,
      institution: row.institution,
      reference: row.reference,
      duration: row.duration,
      note: row.note,
      author: row.author,
      version: row.version,
      createdAt: row.created_at,
    }));
  }

  addTranscription(transcription: Transcription): void {
    this.run(
      "INSERT INTO transcriptions VALUES (?, ?, ?, ?, ?, ?, ?)",
      transcription.recording, transcription.id, transcription.source, transcription.actor,
      transcription.latest, transcription.version, transcription.createdAt,
    );
  }

  transcription(recording: string, id: string): Transcription | undefined {
    const row = this.one<TranscriptionRow>(
      "SELECT * FROM transcriptions WHERE recording = ? AND id = ?", recording, id,
    );
    return row && {
      recording: row.recording,
      id: row.id,
      source: row.source,
      actor: row.actor,
      latest: row.latest,
      version: row.version,
      createdAt: row.created_at,
    };
  }

  transcriptions(recording: string): Transcription[] {
    return this.all<TranscriptionRow>(
      "SELECT * FROM transcriptions WHERE recording = ? ORDER BY id", recording,
    ).map((row) => ({
      recording: row.recording,
      id: row.id,
      source: row.source,
      actor: row.actor,
      latest: row.latest,
      version: row.version,
      createdAt: row.created_at,
    }));
  }

  touchTranscription(recording: string, id: string): void {
    this.run(
      "UPDATE transcriptions SET latest = latest + 1, version = version + 1 WHERE recording = ? AND id = ?",
      recording, id,
    );
  }

  addTranscriptionVersion(version: TranscriptionVersion): void {
    this.run(
      `INSERT INTO transcription_versions
        (recording, transcription, number, parent, actor, note, confirmed_by, confirmed_at, document)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      version.recording, version.transcription, version.number, version.parent, version.actor,
      version.note, version.confirmedBy, version.confirmedAt,
      JSON.stringify({
        source: version.source, scope: version.scope, basis: version.basis, segments: version.segments,
      }),
    );
  }

  transcriptionVersion(recording: string, transcription: string, number: number): TranscriptionVersion | undefined {
    const row = this.one<VersionRow>(
      "SELECT * FROM transcription_versions WHERE recording = ? AND transcription = ? AND number = ?",
      recording, transcription, number,
    );
    return row && this.versionOf(row);
  }

  transcriptionVersions(recording: string, transcription: string): TranscriptionVersion[] {
    return this.all<VersionRow>(
      "SELECT * FROM transcription_versions WHERE recording = ? AND transcription = ? ORDER BY number",
      recording, transcription,
    ).map((row) => this.versionOf(row));
  }

  allTranscriptionVersions(recording: string): TranscriptionVersion[] {
    return this.all<VersionRow>(
      "SELECT * FROM transcription_versions WHERE recording = ? ORDER BY transcription, number", recording,
    ).map((row) => this.versionOf(row));
  }

  private versionOf(row: VersionRow): TranscriptionVersion {
    const document = decode<{
      source: string;
      scope: TranscriptionVersion["scope"];
      basis: TranscriptionVersion["basis"];
      segments: TranscriptionVersion["segments"];
    }>(row.document);
    return {
      recording: row.recording,
      transcription: row.transcription,
      number: row.number,
      parent: row.parent,
      actor: row.actor,
      note: row.note,
      confirmedBy: row.confirmed_by,
      confirmedAt: row.confirmed_at,
      source: document.source,
      scope: document.scope,
      basis: document.basis,
      segments: document.segments,
    };
  }

  addCorrespondence(correspondence: Correspondence): void {
    this.run(
      `INSERT INTO correspondences
        (recording, id, from_transcription, from_version, from_segments, to_transcription, to_version,
         to_segments, relation, note, verified, verified_by, verified_at, actor, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      correspondence.recording, correspondence.id,
      correspondence.from.transcription, correspondence.from.version, JSON.stringify(correspondence.from.segments),
      correspondence.to.transcription, correspondence.to.version, JSON.stringify(correspondence.to.segments),
      correspondence.relation, correspondence.note, Number(correspondence.verified),
      correspondence.verifiedBy, correspondence.verifiedAt, correspondence.actor, correspondence.createdAt,
    );
  }

  correspondence(recording: string, id: string): Correspondence | undefined {
    const row = this.one<CorrespondenceRow>(
      "SELECT * FROM correspondences WHERE recording = ? AND id = ?", recording, id,
    );
    return row && correspondenceOf(row);
  }

  correspondences(recording: string): Correspondence[] {
    return this.all<CorrespondenceRow>(
      "SELECT * FROM correspondences WHERE recording = ? ORDER BY id", recording,
    ).map(correspondenceOf);
  }

  addSuccession(succession: Succession): void {
    this.run(
      "INSERT INTO successions VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      succession.recording, succession.id, JSON.stringify(succession.base),
      JSON.stringify(succession.branches), JSON.stringify(succession.resolutions),
      JSON.stringify(succession), succession.actor, succession.createdAt,
    );
  }

  succession(recording: string, id: string): Succession | undefined {
    const row = this.one<SuccessionRow>(
      "SELECT * FROM successions WHERE recording = ? AND id = ?", recording, id,
    );
    return row && decode<Succession>(row.document);
  }

  successions(recording: string): Succession[] {
    return this.all<SuccessionRow>(
      "SELECT * FROM successions WHERE recording = ? ORDER BY id", recording,
    ).map((row) => decode<Succession>(row.document));
  }

  updateSuccession(succession: Succession): void {
    this.run(
      "UPDATE successions SET resolutions = ?, document = ? WHERE recording = ? AND id = ?",
      JSON.stringify(succession.resolutions), JSON.stringify(succession), succession.recording, succession.id,
    );
  }
}
