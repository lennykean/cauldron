package main

import (
	"context"
	"fmt"
	"maps"
	"regexp"
	"slices"

	v1 "k8s.io/api/core/v1"
)

// environment gives a container's variables in the order of the kubelet: the API's address, envFrom, then env.
// Whatever comes later wins, and can use what came before.
func (c *cluster) environment(ctx context.Context, pod *v1.Pod) (map[string]string, error) {
	env := maps.Clone(c.api)
	if env == nil {
		env = map[string]string{}
	}
	of := pod.Spec.Containers[0]
	for _, from := range of.EnvFrom {
		if want := from.ConfigMapRef; want != nil {
			found, err := c.configMap(ctx, pod.Namespace, want.Name, want.Optional)
			if err != nil {
				return nil, err
			}
			for key, value := range found.Data {
				env[from.Prefix+key] = value
			}
		}
		if want := from.SecretRef; want != nil {
			found, err := c.secret(ctx, pod.Namespace, want.Name, want.Optional)
			if err != nil {
				return nil, err
			}
			for key, value := range found.Data {
				env[from.Prefix+key] = string(value)
			}
		}
	}
	for _, variable := range of.Env {
		value, ok := expand(variable.Value, env), true
		if variable.ValueFrom != nil {
			var err error
			if value, ok, err = c.value(ctx, pod, variable.ValueFrom); err != nil {
				return nil, fmt.Errorf("variable %s: %w", variable.Name, err)
			}
		}
		if ok {
			env[variable.Name] = value
		}
	}
	return env, nil
}

// value says false for an optional key that is not there: then there is no such variable.
func (c *cluster) value(ctx context.Context, pod *v1.Pod, from *v1.EnvVarSource) (string, bool, error) {
	if want := from.ConfigMapKeyRef; want != nil {
		found, err := c.configMap(ctx, pod.Namespace, want.Name, want.Optional)
		if err != nil {
			return "", false, err
		}
		value, ok := found.Data[want.Key]
		if !ok && !may(want.Optional) {
			err = fmt.Errorf("ConfigMap %s has no key %s", want.Name, want.Key)
		}
		return value, ok, err
	}
	if want := from.SecretKeyRef; want != nil {
		found, err := c.secret(ctx, pod.Namespace, want.Name, want.Optional)
		if err != nil {
			return "", false, err
		}
		value, ok := found.Data[want.Key]
		if !ok && !may(want.Optional) {
			err = fmt.Errorf("Secret %s has no key %s", want.Name, want.Key)
		}
		return string(value), ok, err
	}
	value, err := field(pod, from.FieldRef)
	return value, err == nil, err
}

var reference = regexp.MustCompile(`\$(\$|\([^)]*\))`)

// expand puts variables in for $(NAME). A name that nobody has set stays as it is, and $$ is one $.
func expand(text string, env map[string]string) string {
	return reference.ReplaceAllStringFunc(text, func(found string) string {
		if found == "$$" {
			return "$"
		}
		if value, ok := env[found[2:len(found)-1]]; ok {
			return value
		}
		return found
	})
}

func expandAll(texts []string, env map[string]string) []string {
	texts = slices.Clone(texts)
	for i := range texts {
		texts[i] = expand(texts[i], env)
	}
	return texts
}
