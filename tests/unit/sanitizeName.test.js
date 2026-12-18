const { sanitizeProjectName, sanitizeFileName } = require("../../utils/sanitizeName");

describe("utils/sanitizeName", () => {
    describe("sanitizeProjectName", () => {
        it("preserves valid alphanumeric, hyphen, and underscore names", () => {
            expect(sanitizeProjectName("test-project_1")).toBe("test-project_1");
        });

        it("trims whitespace and replaces spaces and special characters with underscores", () => {
            expect(sanitizeProjectName("  My Project! @2026 (v1)  ")).toBe("My_Project_2026_v1");
            expect(sanitizeProjectName("a/b\\c.d'e+f")).toBe("a_b_c_d_e_f");
        });

        it("returns empty string when no valid characters remain", () => {
            expect(sanitizeProjectName("   !!!   ")).toBe("");
            expect(sanitizeProjectName("")).toBe("");
            expect(sanitizeProjectName(null)).toBe("");
        });
    });

    describe("sanitizeFileName", () => {
        it("preserves valid filenames and extensions", () => {
            expect(sanitizeFileName("root_img.jpg")).toBe("root_img.jpg");
            expect(sanitizeFileName("D2_221129T115128_IFCB122_00015.png")).toBe("D2_221129T115128_IFCB122_00015.png");
        });

        it("trims whitespace and replaces spaces and special characters in stem while keeping extension", () => {
            expect(sanitizeFileName("  my photo (1) + test!.jpg  ")).toBe("my_photo_1_test.jpg");
            expect(sanitizeFileName("sub 1.png")).toBe("sub_1.png");
            expect(sanitizeFileName("file.v1.2.jpeg")).toBe("file_v1_2.jpeg");
        });

        it("falls back to 'file' stem if stem contains only special chars", () => {
            expect(sanitizeFileName("!!!.png")).toBe("file.png");
        });
    });
});
