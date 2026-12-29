// ESLint flat configuration: typescript-eslint, React hooks and accessibility (jsx-a11y). Rules from the
// recommended sets only; tighten them in small steps, one commit per rule.
import js from "@eslint/js";
import tseslint from "typescript-eslint";
import reactHooks from "eslint-plugin-react-hooks";
import jsxA11y from "eslint-plugin-jsx-a11y-x";
import globals from "globals";

// Rules that still have findings in the code base: reported as warnings so that `npm run lint` passes. Each one
// goes back to an error (delete its line) once its count reaches zero.
const PENDING = {
  "@typescript-eslint/no-explicit-any": "warn",
  "no-empty": "warn",
  "no-useless-assignment": "warn",
  "no-control-regex": "warn",
};
const PENDING_REACT = {
  "react-hooks/set-state-in-effect": "warn",
  "react-hooks/refs": "warn",
  "react-hooks/use-memo": "warn",
};
const PENDING_A11Y = {
  "jsx-a11y-x/no-autofocus": "warn",
  "jsx-a11y-x/label-has-associated-control": "warn",
  "jsx-a11y-x/heading-has-content": "warn",
  "jsx-a11y-x/no-noninteractive-tabindex": "warn",
};

export default tseslint.config(
  { ignores: ["dist/**", "node_modules/**", "data/**", "captures/**", "recette-captures/**", ".claude/**", "brand/logos/check.mjs"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  { languageOptions: { globals: { ...globals.node } } },
  {
    rules: {
      // A leading underscore marks a parameter or binding kept on purpose (signature, destructuring).
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_", destructuredArrayIgnorePattern: "^_", caughtErrors: "none", ignoreRestSiblings: true },
      ],
      ...PENDING,
    },
  },
  { files: ["web/public/**/*.js"], languageOptions: { globals: { ...globals.browser } } },
  {
    files: ["web/src/**/*.{ts,tsx}"],
    languageOptions: { globals: { ...globals.browser } },
    ...reactHooks.configs.flat.recommended,
    rules: { ...reactHooks.configs.flat.recommended.rules, ...PENDING_REACT },
  },
  { files: ["web/src/**/*.tsx"], ...jsxA11y.configs.recommended, rules: { ...jsxA11y.configs.recommended.rules, ...PENDING_A11Y } },
);
