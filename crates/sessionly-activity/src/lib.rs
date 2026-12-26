//! What a shell command was doing, as a small model reads it.
//!
//! The model gives each of its outputs a probability. A policy file beside
//! it says how those become activities, and how sure the model has to be of
//! the whole answer before it is given: below that the command is left
//! without one.

use serde::{Deserialize, Serialize};

/// How the model's outputs become an answer. Read from `policy.json`.
#[derive(Debug, Clone, Deserialize)]
pub struct Policy {
    /// The name answers are kept under: a model that reads commands
    /// differently has another.
    pub model: String,
    /// What each output of the model is, in its order.
    pub outputs: Vec<String>,
    /// The activities an answer is made of, each the outputs it gathers. Its
    /// probability is the largest of theirs.
    pub activities: Vec<Group>,
    /// An activity is in the answer from this probability up.
    pub threshold: f64,
    /// The answer is given from this confidence up.
    pub cutoff: f64,
    /// The most tokens read at once, and how many two pieces of a longer
    /// command share.
    pub window: usize,
    pub overlap: usize,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Group {
    pub name: String,
    pub of: Vec<String>,
}

/// What is said of one command.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Answer {
    /// The activities, one at least. None when the model was not sure enough
    /// to say, or found none of them: that it is right to find none was
    /// never tested, so it is no answer.
    pub labels: Option<Vec<String>>,
    /// How sure the model is of exactly this set, from 0 to 1.
    pub confidence: f64,
}

impl Policy {
    /// Where each activity's outputs are, or what is wrong with the file.
    pub fn groups(&self) -> Result<Vec<Vec<usize>>, String> {
        let in_range = |v: f64| v > 0.0 && v < 1.0;
        if !in_range(self.threshold) || !(0.0..=1.0).contains(&self.cutoff) {
            return Err("the threshold or the cutoff is not a probability".into());
        }
        if self.window < 2 || self.overlap >= self.window {
            return Err("the window is not one a command can be read through".into());
        }
        if self.model.is_empty() || self.activities.is_empty() {
            return Err("the model or its activities are not named".into());
        }
        self.activities
            .iter()
            .map(|group| {
                if group.of.is_empty() {
                    return Err(format!("{} gathers no output", group.name));
                }
                group
                    .of
                    .iter()
                    .map(|name| {
                        self.outputs
                            .iter()
                            .position(|output| output == name)
                            .ok_or_else(|| format!("{name} is not an output of the model"))
                    })
                    .collect()
            })
            .collect()
    }

    /// The answer for a command whose outputs are `logits`: for one read in
    /// pieces, the largest of each output over the pieces.
    pub fn decide(&self, groups: &[Vec<usize>], logits: &[f32]) -> Answer {
        let mut confidence = 1.0;
        let mut labels = Vec::new();
        for (group, at) in self.activities.iter().zip(groups) {
            let largest = at.iter().map(|&i| logits[i]).fold(f32::MIN, f32::max);
            let p = 1.0 / (1.0 + (-f64::from(largest)).exp());
            if p >= self.threshold {
                labels.push(group.name.clone());
                confidence *= p;
            } else {
                confidence *= 1.0 - p;
            }
        }
        Answer {
            labels: (confidence >= self.cutoff && !labels.is_empty()).then_some(labels),
            confidence,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn policy() -> Policy {
        serde_json::from_value(serde_json::json!({
            "model": "m", "outputs": ["read", "search", "edit", "git"],
            "activities": [
                { "name": "explore", "of": ["read", "search"] },
                { "name": "edit", "of": ["edit"] },
                { "name": "git", "of": ["git"] },
            ],
            "threshold": 0.35, "cutoff": 0.5, "window": 512, "overlap": 64,
        }))
        .unwrap()
    }

    #[test]
    fn an_activity_is_as_likely_as_the_likeliest_of_its_outputs() {
        let policy = policy();
        let groups = policy.groups().unwrap();
        assert_eq!(groups, [vec![0, 1], vec![2], vec![3]]);
        // `search` alone carries `explore`; `git` is sure too.
        let answer = policy.decide(&groups, &[-9.0, 9.0, -9.0, 9.0]);
        assert_eq!(answer.labels, Some(vec!["explore".into(), "git".into()]));
        assert!(answer.confidence > 0.99);
    }

    #[test]
    fn an_answer_the_model_is_not_sure_of_is_not_given() {
        let policy = policy();
        let groups = policy.groups().unwrap();
        // Each at a half: together 0.125, under the cutoff.
        let answer = policy.decide(&groups, &[0.0, 0.0, 0.0, 0.0]);
        assert_eq!(answer.labels, None);
        assert!((answer.confidence - 0.125).abs() < 1e-9);
    }

    #[test]
    fn finding_no_activity_is_no_answer_however_sure() {
        let policy = policy();
        let groups = policy.groups().unwrap();
        let answer = policy.decide(&groups, &[-9.0, -9.0, -9.0, -9.0]);
        assert_eq!(answer.labels, None);
        assert!(answer.confidence > 0.99);
    }

    #[test]
    fn a_policy_that_names_an_output_the_model_lacks_is_refused() {
        let mut wrong = policy();
        wrong.activities[1].of = vec!["lint".into()];
        assert!(wrong.groups().unwrap_err().contains("lint"));
        let mut wrong = policy();
        wrong.threshold = 1.0;
        assert!(wrong.groups().is_err());
    }
}
