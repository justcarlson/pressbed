import { Effect } from "effect";

// A draft's tags are private to its owner. Index a second row without tags for shared search.
// '#' cannot occur in a document path. Both rows are rebuilt in the caller's transaction.
export const reindexPrompt = <A, E>(
  run: (text: string, params: readonly string[]) => Effect.Effect<A, E>,
  id: string,
) =>
  Effect.gen(function* () {
    yield* run(
      `DELETE FROM artifact_search WHERE draft_id = ? AND path IN ('prompt','prompt#shared')`,
      [id],
    );
    yield* run(
      `INSERT INTO artifact_search (draft_id,path,body)
      SELECT d.draft_id, p.path,
        replace(replace(d.title || ' ' ||
          CASE WHEN p.path = 'prompt' THEN coalesce((
            SELECT group_concat(tag, ' ') FROM draft_tags WHERE draft_id = d.draft_id
          ), '') ELSE '' END || ' ' ||
          coalesce(json_extract(a.body, '$.when_to_use'), '') || ' ' ||
          coalesce(json_extract(a.body, '$.body'), ''), char(1), ' '), char(2), ' ')
      FROM drafts d JOIN artifact_docs a ON a.draft_id=d.draft_id AND a.path='prompt'
      CROSS JOIN (SELECT 'prompt' AS path UNION ALL SELECT 'prompt#shared') p
      WHERE d.draft_id=? AND d.artifact_type='prompt'`,
      [id],
    );
  });
