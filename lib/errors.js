"use strict";

/** 基础错误：带机器可读 code 与用户可读 hint。 */
class TaggerError extends Error {
  constructor(message, { code = "TAGGER_ERROR", hint = "", cause = null } = {}) {
    super(message);
    this.name = "TaggerError";
    this.code = code;
    this.hint = hint;
    if (cause) this.cause = cause;
  }
}

/** LM Studio 调用错误：kind 用于重试/中止/提示策略。 */
class LMError extends TaggerError {
  constructor(message, { kind = "http", status = 0, hint = "", retryable = false, cause = null } = {}) {
    super(message, { code: `LM_${kind}`.toUpperCase(), hint, cause });
    this.name = "LMError";
    this.kind = kind;
    this.status = status;
    this.retryable = retryable;
  }
}

/** 图片读取错误（过大/损坏/不支持）。 */
class ImageError extends TaggerError {
  constructor(message, { code = "IMAGE_ERROR", hint = "", cause = null } = {}) {
    super(message, { code, hint, cause });
    this.name = "ImageError";
  }
}

/** 配置错误（非法配置值）。 */
class ConfigError extends TaggerError {
  constructor(message, { code = "CONFIG_ERROR", hint = "", cause = null } = {}) {
    super(message, { code, hint, cause });
    this.name = "ConfigError";
  }
}

module.exports = { TaggerError, LMError, ImageError, ConfigError };
