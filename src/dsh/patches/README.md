# DSH patch overlays

Here `*.patch.yml` files are applied, sorted by filename, after `../deepseek-models.patch.yml`
and before the user layer (`CS_DSH_PATCH_DIR` or `<DATA_DIR>/dsh-patches`).
Keep overlays small and id-targeted so they are easy to review and roll back.
See `docs/dsh-integration.md`.
