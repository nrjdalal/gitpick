// The characters HFS+ leaves out when it compares two names.
const ignored = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g

// True for a name that some disk reads as `.git`, the folder git keeps for
// itself: any letter case, the Windows short name `git~1`, and either with dots
// or spaces, a "\" or a ":" after it. git refuses such names too.
export const isGitName = (name: string) =>
  /^(\.git|git~1)[. ]*($|[\\:])/i.test(name.replace(ignored, ""))
