/** Every release-tooling refusal is one Error whose message names the tool. */
export function fail(message: string): never {
  throw new Error(`asp-release: ${message}`)
}
