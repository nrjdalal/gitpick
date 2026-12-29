// git takes a folder that holds the names HEAD, config, objects and refs for a bare
// repository, and follows that `config`. A picked folder can hold such names. With
// this setting, only a `.git` counts.
export const NO_BARE_REPO = ["-c", "safe.bareRepository=explicit"]
