package io.github.huanfeng.voicelab

// The same models, revisions and checksums as the host (internal/asr/catalog.go).

enum class Tier(val label: String, val short: String) {
    ACCURATE("精准档 · Qwen3-ASR 0.6B", "精准"),
    LIGHT("轻量档 · SenseVoice", "轻量"),
}

data class ModelFile(val path: String, val size: Long, val sha256: String)

data class Model(val id: String, val repo: String, val revision: String, val ramMiB: Int, val files: List<ModelFile>) {
    val size: Long get() = files.sumOf { it.size }
}

object Catalog {
    val models = mapOf(
        Tier.ACCURATE to Model(
            id = "sherpa-onnx-qwen3-asr-0.6B-int8-2026-03-25",
            repo = "csukuangfj2/sherpa-onnx-qwen3-asr-0.6B-int8-2026-03-25",
            revision = "68818b2313fe77bd06f6a7c5068ff3ef59d02b8a",
            ramMiB = 1600,
            files = listOf(
                ModelFile("conv_frontend.onnx", 44148281, "d22dc4423e0940e49884e903d2ea2f7e5567c14fc1aed97e4e26d6b8f208ef9e"),
                ModelFile("encoder.int8.onnx", 182491662, "60748d3e6744a57c9c91e1b17424a6c2990567e8adceb0783940c03ed98fa9d9"),
                ModelFile("decoder.int8.onnx", 755914231, "4f6885be5959ae26af3089d38ee7972c5fafbeeb1cf8d5e76eab6d8b61ca5771"),
                ModelFile("tokenizer/merges.txt", 1671853, "8831e4f1a044471340f7c0a83d7bd71306a5b867e95fd870f74d0c5308a904d5"),
                ModelFile("tokenizer/tokenizer_config.json", 12487, "4942d005604266809309cabc9f4e9cb89ce855d59b14681fdc0e1cc62ea26c4c"),
                ModelFile("tokenizer/vocab.json", 2776833, "ca10d7e9fb3ed18575dd1e277a2579c16d108e32f27439684afa0e10b1440910"),
            ),
        ),
        Tier.LIGHT to Model(
            id = "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09",
            repo = "csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09",
            revision = "355f4d4884d8afd08aef04b9007a8556d7b463b2",
            ramMiB = 450,
            files = listOf(
                ModelFile("model.int8.onnx", 237115547, "12ca1a2ae7ecf3e0019ef2822307ee0b5cadc9196569e379b4c4026f8205276d"),
                ModelFile("tokens.txt", 315894, "f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc"),
            ),
        ),
    )

    /** Tried in order; the mirror helps where huggingface.co is slow or blocked. */
    val sources = listOf("https://huggingface.co", "https://hf-mirror.com")

    val builtinHotwords = listOf(
        "Claude Code", "Codex", "CC Remote", "GitHub", "git", "commit", "rebase", "merge", "pull request", "branch",
        "README", "API", "JSON", "YAML", "TOML", "HTTP", "WebSocket", "OAuth", "token", "SQL", "CSS", "HTML",
        "React", "useEffect", "useState", "TypeScript", "JavaScript", "Node", "npm", "pnpm", "Vite", "Tailwind",
        "Go", "Rust", "Python", "Docker", "Linux", "macOS", "Windows", "shell", "PowerShell", "bash", "SSH",
        "MCP", "prompt", "diff", "bug", "debug", "TypeError", "lint", "build", "deploy",
    ).joinToString(",")
}
