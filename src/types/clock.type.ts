/**
 * A time source (ms). It is substituted in specs so that the ceilings are checked without
 * waiting. The cache clock must return a finite number: a step back or a non-number
 * evict the whole cache (what was taken by the previous clock proves nothing anymore).
 */
export type Clock = () => number;
