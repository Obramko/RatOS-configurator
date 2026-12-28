'use client';
import { createContext } from 'react';

/** Whether Moonraker accepts requests on the current connection. Set by the MoonrakerAuthProvider. */
export const MoonrakerAuthContext = createContext({ authorized: true });
