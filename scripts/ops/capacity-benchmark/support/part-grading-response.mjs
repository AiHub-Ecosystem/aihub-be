/**
 * Completes the captured Part result the way the provider answers it.
 *
 * The provider echoes the identifier it was asked for, and the gateway refuses
 * any other; the capture redacts it. The capture also predates
 * `error_priority`, which the gateway requires, so the provider's own sample of
 * that field is added.
 *
 * @param {string} fixture `grading-v2-part-post.200.json`
 * @param {string} prioritySample `grading-v2-error-priority.provider-sample.json`
 * @param {string} body the provider request
 * @returns {string}
 */
export function partGradingResponse(fixture, prioritySample, body) {
  const requested = /"part_result_id":"([\w-]+)"/.exec(body)?.[1] ?? '';
  const result =
    /** @type {{data: {meta: Record<string, unknown>, error_priority?: unknown}}} */ (
      JSON.parse(fixture)
    );
  result.data.meta.part_result_id = requested;
  result.data.error_priority = /** @type {{part_result: unknown}} */ (
    JSON.parse(prioritySample)
  ).part_result;
  return JSON.stringify(result);
}

/**
 * Adds the provider's own `error_priority` sample to the captured question
 * result, which predates that field too.
 *
 * @param {string} fixture `grading-v2-question-post.200.json`
 * @param {string} prioritySample `grading-v2-error-priority.provider-sample.json`
 * @returns {string}
 */
export function questionGradingResponse(fixture, prioritySample) {
  const result = /** @type {{data: {error_priority?: unknown}}} */ (
    JSON.parse(fixture)
  );
  result.data.error_priority = /** @type {{question_result: unknown}} */ (
    JSON.parse(prioritySample)
  ).question_result;
  return JSON.stringify(result);
}
