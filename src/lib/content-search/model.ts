export const contentSearchProviders = ["conversations", "memory", "library"] as const;
export type ContentSearchProvider = typeof contentSearchProviders[number];
export const contentSearchLabels: Record<ContentSearchProvider, string> = {
  conversations: "Conversations", memory: "Private memory", library: "Library",
};
export const contentSearchCoverage: Record<ContentSearchProvider, string> = {
  conversations: "Your conversation titles.",
  memory: "Your active private memories. Shared, historical, archived and working memory are excluded.",
  library: "Your captures, recordings, transcripts, project artifacts and currently authorized indexed sources. Unindexed or revoked connections are excluded.",
};
