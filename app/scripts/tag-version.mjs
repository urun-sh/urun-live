// electron-builder parent config (package.json "build.extends"): the app's version is the git tag's.
// On a pushed app-vX.Y.Z tag, GitHub Actions sets GITHUB_REF_TYPE=tag and GITHUB_REF_NAME=app-vX.Y.Z,
// and the installers, the update feed and app.getVersion() all say X.Y.Z. Anywhere else (a pull
// request, a branch, a laptop) this adds nothing and package.json's version stands.

const TAG = /^app-v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/;

/** The version a tag build must carry, or undefined when this is not an app-v* tag build. */
export function versionFromTag(env = process.env) {
	if (env.GITHUB_REF_TYPE !== "tag") return undefined;
	return TAG.exec(env.GITHUB_REF_NAME ?? "")?.[1];
}

export default () => {
	const version = versionFromTag();
	return version ? { extraMetadata: { version } } : {};
};
