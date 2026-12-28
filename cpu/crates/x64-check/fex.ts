// Collects FEX-Emu's assembly tests in one file, `fex/tests.txt`:
//
//     node cpu/crates/x64-check/fex.ts SOURCE
//
// SOURCE is a clone of https://github.com/FEX-Emu/FEX, which has the MIT license. Each test
// says in a comment what the registers must hold at the end. Its authors compare that with real
// x86-64 CPUs. nasm runs in a container, because no PC has it by default.

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

/** What our CPU can do beyond SSE2. The names are those of the tests. */
const FEATURES = ["SSSE3", "SSE4.1", "SSE4.2"];

/** Tests that need something else, and do not say so. A name can also be that of a folder. */
const OTHERS = [
    // AVX, ADX, BMI, FSGSBASE and others
    ["FEX_bugs/REX/0F_38", "FEX_bugs/o16_cvttss2si", "FEX_bugs/o16_movd", "FEX_bugs/pdep_overlap"],
    ["FEX_bugs/o16_segmentpushpop", "FEX_bugs/two_byte_0xbx", "FEX_bugs/vroundscalar_sve256"],
    ["Primary/Primary_D7", "REP/F3_BD", "REP/F3_BD_2", "REP/F3_BD_3", "REP/F3_BD_4", "modrm_oob"],
    ["Secondary/15_F3_00", "Secondary/15_F3_01", "Secondary/15_F3_02", "Secondary/15_F3_02_2"],
    ["Secondary/15_F3_03", "Secondary/15_F3_03_2"],
    // Linux
    ["FEX_bugs/32bit_syscall", "TwoByte/0F_02"],
    // Jumps to other code segments, and questions about them. Linux has only one for us.
    ["Primary/Primary_CF", "PrimaryGroup/5_FF_05", "PrimaryGroup/5_FF_05_03_o32"],
    ["PrimaryGroup/5_FF_05_03_o32_imm", "PrimaryGroup/5_FF_05_03_o64"],
    ["PrimaryGroup/5_FF_05_03_o64_imm", "Secondary/06_XX_00", "Secondary/07_XX_04"],
    // Changes code and runs it without a jump. The manual asks for a jump.
    ["SelfModifyingCode/SameBlock"],
].flat();

/** These lists name the tests whose values are not those of a real CPU. */
const LISTS = ["Disabled_Tests", "Known_Failures", "Disabled_Tests_host", "Known_Failures_host"];

type Config = {
    HostFeatures?: string[];
    Env?: Record<string, string>;
    MemoryRegions?: Record<string, string>;
    MemoryData?: Record<string, string>;
    RegData?: Record<string, string | string[]>;
};

const [source] = process.argv.slice(2);
if (!source) throw new Error("Usage: node fex.ts SOURCE");
const folder = resolve(source, "unittests/ASM");
const skipped = new Set(LISTS.flatMap(namesInList));
const tests = findTests().filter((test) => canRun(test.name, test.config));
const codes = assemble(tests.map((test) => test.name));

const parts = tests.map(({ name, config }, index) => {
    const lines = [`test ${name}`, `code ${toText(codes[index]!)}`];
    for (const [start, size] of Object.entries(config.MemoryRegions ?? {})) {
        lines.push(`region ${toHex(start)} ${toHex(size)}`);
    }
    for (const [start, bytes] of Object.entries(config.MemoryData ?? {})) {
        lines.push(`memory ${toHex(start)} ${bytesOf(bytes)}`);
    }
    for (const [register, values] of Object.entries(config.RegData ?? {})) {
        lines.push(`expect ${register.toUpperCase()} ${[values].flat().map(toHex).join(" ")}`);
    }
    return lines.join("\n") + "\n";
});
const target = resolve(import.meta.dirname, "fex");
mkdirSync(target, { recursive: true });
writeFileSync(join(target, "tests.txt"), parts.join("\n"));
writeFileSync(join(target, "LICENSE"), readFileSync(resolve(source, "LICENSE")));
console.log(`${tests.length} tests`);

function namesInList(list: string): string[] {
    let text: string;
    try {
        text = readFileSync(join(folder, list), "utf8");
    } catch {
        return [];
    }
    const lines = text.split("\n").map((line) => line.trim());
    return lines
        .filter((line) => line !== "" && !line.startsWith("#"))
        .map((line) => line.replace(/^Test_/, "").replace(/\.asm$/, ""));
}

function findTests(): { name: string; config: Config }[] {
    const files = readdirSync(folder, { recursive: true, encoding: "utf8" });
    const names = files.filter((file) => file.endsWith(".asm")).map((file) => file.slice(0, -4));
    return names.sort().flatMap((name) => {
        const text = readFileSync(join(folder, `${name}.asm`), "utf8");
        const config = /%ifdef CONFIG\s*([^]*?)%endif/.exec(text)?.[1];
        return config ? [{ name, config: JSON.parse(config) as Config }] : [];
    });
}

function canRun(name: string, config: Config): boolean {
    // With this, FEX calculates with 64 bits instead of 80, and expects the results of that.
    if (config.Env?.["FEX_X87REDUCEDPRECISION"]) return false;
    if (OTHERS.includes(name) || OTHERS.includes(name.split("/")[0]!)) return false;
    return !skipped.has(name) && (config.HostFeatures ?? []).every((f) => FEATURES.includes(f));
}

/** Runs nasm as FEX does. */
function assemble(names: string[]): Buffer[] {
    // The VM sees the folder of the project, but not the usual one for temporary files.
    const output = mkdtempSync(resolve(source!, "../assembled-"));
    try {
        writeFileSync(join(output, "names"), names.join("\n") + "\n");
        const script = `
            apk add --quiet nasm
            cd /src/unittests/ASM
            number=0
            while read name; do
                { echo "BITS 64"; cat "$name.asm"; echo; echo ret; } > /tmp/test.asm
                nasm -i Includes/ -i "$(dirname "$name")/" /tmp/test.asm -o "/out/$number" ||
                    echo "$name" >&2
                number=$((number + 1))
            done < /out/names`;
        const volumes = ["-v", `${resolve(source!)}:/src:ro`, "-v", `${output}:/out`];
        const image = "127.0.0.1:5001/library/alpine";
        const options = ["run", "--rm", "--name", `cauldron-x64-nasm-${process.pid}`, ...volumes];
        execFileSync("docker", [...options, image, "sh", "-c", script], { stdio: "inherit" });
        return names.map((_, index) => readFileSync(join(output, `${index}`)));
    } finally {
        rmSync(output, { recursive: true });
    }
}

/** Bytes as hexadecimal digits. `+N` stands for N zeros, because many tests have a lot. */
function toText(bytes: Buffer): string {
    const text = bytes.toString("hex");
    return text.replace(/(?<=^(?:..)*)(?:00){16,}/g, (zeros) => ` +${zeros.length / 2} `).trim();
}

function toHex(value: string): string {
    return BigInt(value).toString(16);
}

/** `0x1234 0x56` and `12 34` both give bytes, with the lowest one of each number first. */
function bytesOf(text: string): string {
    const numbers = text.trim().split(/\s+/);
    return numbers.map((n) => Buffer.from(n.replace(/^0x/i, ""), "hex").reverse().toString("hex")).join("");
}
