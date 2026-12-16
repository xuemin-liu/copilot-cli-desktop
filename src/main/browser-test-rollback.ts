// Shared by the full browser guide and the short instructions the Linux CLI loads before using a tool.
export const BROWSER_TEST_ROLLBACK = `Before changing application settings for a test, record their original values without exposing secrets.
If you cannot safely restore a setting, ask before changing it. Unless the user explicitly asks to keep
a change, restore each setting after the test, even on failure or cancellation. Reopen or reload the
settings and verify the saved values against the originals. Restoring the viewport does not undo changes
to the application. Report rollback separately from the test result. Name any changes kept by request,
left in place or unverified, and explain how to finish restoring them.`
