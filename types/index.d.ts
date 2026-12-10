// bumped whenever scout's view of the session changes, so a drawing that reads it is drawn again
export type ScoutStamp = number;

declare module 'claude-code' {
  interface PluginState {
    scout: { stamp: ScoutStamp };
  }
}
