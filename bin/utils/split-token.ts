// Splits `https://<token>@<host>/<owner>/<repo>` into the address without the
// token, and the `git -c` arguments that make this one git call use the token for
// that owner's repos. git saves the address of a clone but not a `-c` value, which
// must come before the subcommand: after `clone` it would be saved too.
export const splitToken = (repoUrl: string): { url: string; auth: string[] } => {
  const [, token, owner, rest] = repoUrl.match(/^https:\/\/([^]+)@([^/@]+\/[^/]+\/)([^]*)$/) ?? []
  if (!token) return { url: repoUrl, auth: [] }
  const base = `https://${owner}`
  // git ends the name of a `-c` setting at the first "=".
  const withToken = `https://${token.replaceAll("=", "%3D")}@${owner}`
  return { url: base + rest, auth: ["-c", `url.${withToken}.insteadOf=${base}`] }
}
