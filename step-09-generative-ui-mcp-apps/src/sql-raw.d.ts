// Vite-style raw imports of .sql files (used by the test suite to load
// the D1 migration as a string). The generated worker types declare
// "*.sql" modules but not the "?raw" suffix form.
declare module "*.sql?raw" {
	const content: string;
	export default content;
}
