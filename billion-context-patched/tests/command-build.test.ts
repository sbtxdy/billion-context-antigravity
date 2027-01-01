import assert from "node:assert/strict";
import test from "node:test";
import { compactBuild } from "../src/command-build.ts";

const header = "Created At: 2026-12-01 10:00:00\r\nCompleted At: 2026-12-01 10:00:01\r\nCommand exited with code 0.\r\nCommand output:\r\n\r\n";
const summary = "===================== 20 passed in 0.21s =====================";
const verbose = [
    "===================== test session starts =====================",
    "platform win32 -- Python 3.12.5, pytest-8.3.4, pluggy-1.5.0", "rootdir: D:\\example", "collecting ... collected 20 items", "",
    ...Array.from({ length: 20 }, (_, i) => "tests/api/test_" + Math.floor(i / 10) + ".py::TestApi::test_response[" + i + "] PASSED    [" +
        String((i + 1) * 5).padStart(3) + "%]"),
    "", summary, "",
].join("\r\n");
const quiet = [".".repeat(72) + " [ 33%]", ".".repeat(72) + " [ 66%]", ".".repeat(72) + " [100%]", "216 passed in 0.42s"].join("\n");

test("pytest groups verbose successes with every node ID and preserves receipt, metadata, totals and CRLF", () => {
    for (const command of ["pytest -v", "pytest.exe -vv", "python -m pytest -v tests", "py -3.12 -m pytest -v", "python3 -m pytest -v"]) {
        const view = compactBuild(command, header + verbose)!;
        assert.ok(view.startsWith(header + verbose.slice(0, verbose.indexOf("tests/api/"))));
        assert.ok(view.endsWith("\r\n\r\n" + summary + "\r\n"));
        for (let i = 0; i < 2; i++) {
            const names = Array.from({ length: 10 }, (_, j) => "TestApi::test_response[" + (10 * i + j) + "]");
            assert.ok(view.includes("tests/api/test_" + i + ".py:: [10 passed]\r\n" + names.join("\r\n")));
        }
        assert.ok(view.length < (header + verbose).length * 0.8);
    }
});

test("pytest counts only complete success reports and rejects mixed output and stale summaries", () => {
    assert.equal(compactBuild("pytest -q", quiet), "[72 passed]\n".repeat(3) + "216 passed in 0.42s");
    for (const bad of [
        quiet.replace("216", "215"), quiet.replace("100%", "99%"), quiet.replace(".", "F"),
        verbose.replace("PASSED", "FAILED"), verbose.replace("PASSED", "XFAIL"), verbose.replace("PASSED", "SKIPPED"),
        verbose.replace("20 items", "21 items"), verbose.replace("PASSED", "PASSED warning: consider upgrading"),
        verbose.replace(summary, ""), verbose + "Traceback: broken test\r\n",
        verbose.replace("collected 20", "warning\r\ncollected 20"), verbose.replace("\r\n", "\n"),
        verbose.replace("test_response[2] PASSED", "test_response[2] PASSED\r\nextra"),
    ]) assert.equal(compactBuild("python -m pytest -v", bad), undefined);
});

const object = "Building CXX object CMakeFiles/app.dir/src/";
const names = Array.from({ length: 19 }, (_, i) => "file_" + i + ".cpp.obj");
const ninja = ["ninja: Entering directory 'build'", ...names.map((name, i) => "[" + (i + 1) + "/20] " + object + name),
    "[20/20] Linking CXX executable app.exe", ""].join("\n");
const make = [...names.map((name, i) => "[" + String((i + 1) * 5).padStart(3) + "%] " + object + name),
    "[100%] Linking CXX executable app", "[100%] Built target app"].join("\n");

test("CMake Ninja and Makefile builds preserve all object paths in order and link/target lines", () => {
    for (const command of ["ninja -C build", 'cmake --build "build debug" --config Debug']) {
        assert.equal(compactBuild(command, ninja), "ninja: Entering directory 'build'\n[1/20]..[19/20] " + object + " [19 objects]\n" +
            names.join("\n") + "\n[20/20] Linking CXX executable app.exe\n");
    }
    assert.equal(compactBuild("cmake.exe --build build", make), "[  5%]..[ 95%] " + object + " [19 objects]\n" +
        names.join("\n") + "\n[100%] Linking CXX executable app\n[100%] Built target app");
});

test("build diagnostics, missing steps, unrelated commands, shell chains and tiny gains all pass through", () => {
    for (const body of [
        ninja.replace("[5/20]", "[4/20]"), ninja.replace("[6/20]", "[6/21]"), ninja.replace("[5/20]", "warning: unused\n[5/20]"),
        ninja.replace("[5/20]", "FAILED: file_4.cpp.obj\n[5/20]"), ninja.replace("[1/20]", "[  5%]"),
        ninja.replace("[1/20]", "\x1b[0m[1/20]"), ninja.replace("[20/20]", "[19/20]"), ninja + "build stopped",
        ninja.slice(0, ninja.indexOf("[20/20]")), make.replace("[100%] Built", "[ 88%] Built"),
        "[1/2] Building C object main.o\n[2/2] Linking C executable app", ninja.repeat(300),
    ]) assert.equal(compactBuild("cmake --build out", body), undefined);
    for (const command of ["cmake -S .", "cmake --build out | tee logs", "ninja && echo done", "ninja \nother", 'ninja "bad', "python build.py", "pytest"]) {
        assert.equal(compactBuild(command, ninja), undefined);
    }
    for (const command of ["python -c pytest", "python -m pytest -v; exit 0", "pytest -q && true", "ninja", "py.test tee | more"]) {
        assert.equal(compactBuild(command, verbose), undefined);
    }
});
