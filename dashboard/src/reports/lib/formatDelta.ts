import { formatSignedDeltaPlain } from '@lionscope/protocol/reports';

/** Keep protocol rounding and signs, placing the estimate marker beside the magnitude. */
export const formatDelta: typeof formatSignedDeltaPlain = (ms, options) =>
  formatSignedDeltaPlain(ms, options).replace(/^~([+−])/, '$1~');
