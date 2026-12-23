'use client';

import { useEffect } from 'react';
import { installModalFocus } from '@/lib/modal-focus';

/** Keeps the keyboard inside whichever window is open, on every page: see lib/modal-focus.ts. */
export function ModalFocus() {
  useEffect(() => installModalFocus(document), []);
  return null;
}
