/**
 * A model id in OpenRouter's `vendor/model` form: lowercase letters, digits and `. _ -` in the vendor part,
 * then exactly one `/`, then the model part (which may also carry `:` for a variant such as `:free`). The leading
 * character is a letter or digit and the slash is required, so a bare hex string never matches.
 */
export const MODEL_ID_PATTERN = "^[a-z0-9][a-z0-9._-]{0,63}/[a-z0-9][a-z0-9._:-]{0,126}$";
