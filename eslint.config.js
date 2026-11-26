export default [
  {
    files: ["**/*.js"],
    languageOptions: {
      sourceType: "module",
      ecmaVersion: "latest",
      globals: {
        // Browser
        window: "readonly",
        document: "readonly",
        OffscreenCanvas: "readonly",
        requestAnimationFrame: "readonly",
        cancelAnimationFrame: "readonly",
        console: "readonly",
        location: "readonly",
        navigator: "readonly",
        setTimeout: "readonly",
        clearTimeout: "readonly",
        performance: "readonly",
        setInterval: "readonly",
        clearInterval: "readonly",
        // Node
        process: "readonly",
        Buffer: "readonly",
        __dirname: "readonly",
        require: "readonly",
        module: "readonly",
        exports: "readonly",
        // Cesium
        Cesium: "readonly",
        Cartesian3: "readonly",
        Matrix4: "readonly",
        Matrix3: "readonly",
        Ellipsoid: "readonly",
        JulianDate: "readonly",
        Color: "readonly",
        HeadingPitchRange: "readonly",
        Transforms: "readonly",
        Viewer: "readonly",
        CzmlDataSource: "readonly",
        Entity: "readonly",
        // Runner de tests Node (run-tests.mjs)
        describe: "readonly",
        it: "readonly",
        expect: "readonly",
        beforeEach: "readonly",
        afterEach: "readonly",
      },
    },
    rules: {
      "no-unused-vars": ["error", { argsIgnorePattern: "^_" }],
      "no-console": "off",
      "no-empty": "off",
      "no-undef": "error",
    },
  },
  {
    // E2E tests use ESM imports; keep module source type.
    files: ["tests/e2e/**/*.js"],
    languageOptions: {
      sourceType: "module",
    },
  },
];
