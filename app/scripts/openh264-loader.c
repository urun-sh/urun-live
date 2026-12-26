/*
 * A loader for Cisco's OpenH264 binary, built into the app's ffmpeg on Linux (scripts/stage-ffmpeg.mjs).
 *
 * ffmpeg's libopenh264 encoder links to OpenH264's three entry points. This library has the same
 * names and soname as OpenH264's (libopenh264.so.8), but contains none of its code: it opens the real
 * binary, which the app has downloaded from Cisco (scripts/openh264.mjs, src/openh264.ts), from the
 * path in URUN_OPENH264_LIBRARY the first time an encoder is made, and passes the calls on. The app's
 * ffmpeg therefore starts and does everything but encode H.264 whether or not that binary is there
 * (Cisco's patent license covers only a binary downloaded to the user's device, and the user must be
 * able to turn it off), and an encoder it makes is Cisco's own code.
 *
 * The same approach as Firefox's. This file is MIT-licensed like the rest of the app. The headers it
 * includes are OpenH264's (BSD-2-Clause), for the types only.
 */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>

#include "wels/codec_api.h"
#include "wels/codec_ver.h"

static int (*real_create)(ISVCEncoder **);
static void (*real_destroy)(ISVCEncoder *);
static OpenH264Version (*real_version)(void);
static void (*real_version_ex)(OpenH264Version *);
static pthread_once_t once = PTHREAD_ONCE_INIT;
static int loaded;

static void load(void)
{
	const char *path = getenv("URUN_OPENH264_LIBRARY");
	void *lib;

	if (!path || !*path || access(path, F_OK) != 0) {
		fprintf(stderr, "uRun Live: the OpenH264 video codec is not installed, or is turned off (Help > OpenH264 Video Codec)\n");
		return;
	}
	lib = dlopen(path, RTLD_NOW | RTLD_LOCAL);
	if (!lib) {
		fprintf(stderr, "uRun Live: the OpenH264 video codec could not be loaded: %s\n", dlerror());
		return;
	}
	real_create = (int (*)(ISVCEncoder **))dlsym(lib, "WelsCreateSVCEncoder");
	real_destroy = (void (*)(ISVCEncoder *))dlsym(lib, "WelsDestroySVCEncoder");
	real_version = (OpenH264Version (*)(void))dlsym(lib, "WelsGetCodecVersion");
	real_version_ex = (void (*)(OpenH264Version *))dlsym(lib, "WelsGetCodecVersionEx");
	loaded = real_create && real_destroy;
	if (!loaded)
		fprintf(stderr, "uRun Live: %s is not an OpenH264 binary\n", path);
}

int WelsCreateSVCEncoder(ISVCEncoder **encoder)
{
	pthread_once(&once, load);
	if (!loaded)
		return -1;
	return real_create(encoder);
}

void WelsDestroySVCEncoder(ISVCEncoder *encoder)
{
	pthread_once(&once, load);
	if (loaded)
		real_destroy(encoder);
}

/* Before an encoder is made, and with no binary, the version the headers were taken from: ffmpeg only compares it. */
OpenH264Version WelsGetCodecVersion(void)
{
	OpenH264Version version = { OPENH264_MAJOR, OPENH264_MINOR, OPENH264_REVISION, OPENH264_RESERVED };

	pthread_once(&once, load);
	return loaded && real_version ? real_version() : version;
}

void WelsGetCodecVersionEx(OpenH264Version *version)
{
	pthread_once(&once, load);
	if (loaded && real_version_ex) {
		real_version_ex(version);
		return;
	}
	*version = WelsGetCodecVersion();
}
