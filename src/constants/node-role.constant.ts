import { deepFreeze } from '../deep-freeze';

/** The role of the node the read went to. */
export const NODE_ROLE = {
  primary: 'primary',
  replica: 'replica',
} as const;
deepFreeze(NODE_ROLE);
