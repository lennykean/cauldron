//! Changes the settings of an image with instructions: `docker commit --change` and
//! `docker import --change`.

use crate::error::{Error, Result};
use crate::image::{Image, Settings};
use crate::pattern::Patterns;
use crate::plan::Options;
use crate::{Dockerfile, Planner, instruction, parser};

/// The others need files, or a build.
const ALLOWED: [&str; 11] = [
    "CMD",
    "ENTRYPOINT",
    "ENV",
    "EXPOSE",
    "HEALTHCHECK",
    "LABEL",
    "ONBUILD",
    "STOPSIGNAL",
    "USER",
    "VOLUME",
    "WORKDIR",
];

pub fn change(mut settings: Settings, instructions: &[String]) -> Result<Settings> {
    let text = instructions.join("\n");
    for statement in &parser::parse(&text)?.statements {
        let name = &statement.keyword;
        if !ALLOWED.contains(&name.to_ascii_uppercase().as_str()) {
            return Err(Error::new(format!("{name} is not a valid change command")));
        }
        instruction::read(statement, &instruction::room())?;
    }
    // The same as an image that is based on this one. Only then, triggers would do something.
    let triggers = std::mem::take(&mut settings.on_build);
    let is_escaped = settings.args_escaped;
    // A build adds the usual path if there is none.
    let has_path = settings.env.iter().any(|variable| variable.starts_with("PATH="));
    if !has_path {
        settings.env.insert(0, "PATH=".into());
    }
    let dockerfile = Dockerfile::parse(&format!("FROM settings\n{text}"))?;
    let options = Options::default();
    let mut planner = Planner::new(&dockerfile, &options)?;
    for (index, base) in planner.missing() {
        let mut image = Image { config: settings.clone(), ..Image::default() };
        image.set_platform(base.platform);
        planner.provide(index, image, "settings")?;
    }
    let mut changed = planner.finish(&Patterns::default())?.image.config;
    changed.on_build.splice(..0, triggers);
    changed.args_escaped = is_escaped;
    if !has_path {
        changed.env.retain(|variable| variable != "PATH=");
    }
    Ok(changed)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn changed(settings: &str, instructions: &[&str]) -> std::result::Result<String, String> {
        let instructions: Vec<String> = instructions.iter().map(|it| it.to_string()).collect();
        let settings = serde_json::from_str(settings).unwrap();
        let changed = change(settings, &instructions).map_err(|error| error.message)?;
        Ok(serde_json::to_string(&changed).unwrap())
    }

    #[test]
    fn changes_settings() {
        let before = r#"{"Env":["A=1"],"Cmd":["sh"],"WorkingDir":"/a","OnBuild":["RUN x"]}"#;
        let changes = [
            "ENV B=$A-2",
            "workdir b",
            "ENTRYPOINT [\"run\"]",
            "EXPOSE 80",
            "ONBUILD RUN y",
            "LABEL a=b \\\n c=d",
        ];
        let after = concat!(
            r#"{"ExposedPorts":{"80/tcp":{}},"Env":["A=1","B=1-2"],"Entrypoint":["run"],"#,
            r#""WorkingDir":"/a/b","Labels":{"a":"b","c":"d"},"OnBuild":["RUN x","RUN y"]}"#,
        );
        assert_eq!(changed(before, &changes).unwrap(), after);
        assert_eq!(changed("{}", &["CMD a b"]).unwrap(), r#"{"Cmd":["/bin/sh","-c","a b"]}"#);
    }

    #[test]
    fn says_what_it_cannot_change() {
        let wrong = |instruction| changed("{}", &[instruction]).unwrap_err();
        assert_eq!(wrong("RUN x"), "RUN is not a valid change command");
        assert_eq!(wrong("Foo"), "Foo is not a valid change command");
        assert_eq!(wrong("USER"), "USER requires exactly one argument");
        assert_eq!(wrong("EXPOSE x"), "invalid containerPort: x");
    }
}
